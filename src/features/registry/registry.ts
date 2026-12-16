import { rm } from 'node:fs/promises'

import { PandaError } from '../../core/errors.ts'
import type { GitHubClient, Release, UploadedAsset } from './github.ts'
import {
  MANIFESTS_DIR,
  appendArtifact,
  assetName,
  formatVersion,
  manifestPath,
  nextRevision,
  parseManifest,
  releaseTag,
  removeArtifact,
  serializeManifest,
} from './manifest.ts'
import type { Arch, Artifact, Manifest } from './manifest.ts'

/** How many Manifests are read at the same time when listing a Registry. */
const READ_CONCURRENCY = 8
/** How often a Manifest write is tried again after someone else changed the file. */
const WRITE_ATTEMPTS = 3
/** How many Revision slots a Publish will try when another Publish claims the same tag concurrently. */
const PUBLISH_ATTEMPTS = 5

/** What `panda publish` hands over once the archive is built. */
export type PublishInput = {
  name: string
  version: string
  /** Replaces the Package's description when given. */
  description: string | undefined
  arch: Arch
  /** Content digest of the files, see `digestTree`. */
  digest: string
  /** File names of the Apps in the archive. */
  apps: string[]
  /** File names of the Bins in the archive. */
  bins: string[]
  /** The archive on disk. */
  archive: { file: string; size: number; sha256: string }
  /** The time recorded as `publishedAt`. */
  now: Date
}

/** Callbacks invoked during {@link Registry.publishArtifact}. */
export type PublishCallbacks = {
  /** Called right before uploading an archive for the claimed Revision and asset name. */
  onAttempt?: (revision: number, assetFileName: string) => void
  /** Called with the number of bytes uploaded so far. */
  onUpload?: (sentBytes: number) => void
  /**
   * Re-checks the fresh Manifest before claiming a Revision or retrying a Manifest commit.
   * Used by `publishPackage` to refuse silently dropping Apps/Bins added by a concurrent Publish.
   */
  validateManifest?: (manifest: Manifest | undefined) => void
}

/** A Manifest paired with the blob SHA required for optimistic-lock updates or deletion. */
export type ManifestSnapshot = {
  manifest: Manifest
  sha: string
}

/** The confirmed target handed to {@link Registry.unpublishArtifacts}. */
export type UnpublishInput = {
  name: string
  /** Snapshot read before user confirmation; pins the SHA and initial Manifest. */
  snapshot: ManifestSnapshot
  /** Exact Artifact to remove (pinned by asset identity), or `undefined` to remove the whole Package. */
  target: { version: string; revision: number; assetId: number; assetSha256: string } | undefined
  /** Whether the confirmed plan deletes the Manifest file itself (whole Package or sole Artifact). */
  deleteManifest: boolean
  /** The exact Artifacts the user confirmed deleting. */
  confirmed: Artifact[]
}

/** Result of {@link Registry.unpublishArtifacts}. */
export type UnpublishRegistryResult = {
  removed: Artifact[]
  packageRemoved: boolean
  remaining: number
  warnings: string[]
}

/** A Manifest that could not be read, reported by {@link Registry.listManifests} instead of failing the list. */
export type ManifestProblem = {
  name: string
  message: string
}

/**
 * One Registry: a GitHub repository with a Manifest per Package and a Release per Artifact.
 *
 * All commands reach the Registry through this class. It knows the layout
 * (`packages/<name>.json`, tag `<name>@<version>[_<revision>]`) and the one rule that
 * keeps a Publish safe: the Manifest is written last, so `panda install` never sees
 * an Artifact whose upload did not finish.
 *
 * @example
 * ```ts
 * const registry = new Registry('laststance/pandabrew-registry', github)
 * const manifest = await registry.readManifest('rnote')
 * ```
 */
export class Registry {
  /** `owner/name` of the GitHub repository. */
  readonly repo: string
  readonly #github: GitHubClient

  /**
   * @param repo - `owner/name` of the GitHub repository.
   * @param github - The client that carries the token.
   */
  constructor(repo: string, github: GitHubClient) {
    this.repo = repo
    this.#github = github
  }

  /**
   * Reads the Manifest of a Package.
   *
   * @param name - Package name.
   * @returns The Manifest, or `undefined` when the Registry has no such Package.
   * @throws PandaError `INVALID_MANIFEST` when the file cannot be understood.
   */
  async readManifest(name: string): Promise<Manifest | undefined> {
    return (await this.readManifestSnapshot(name))?.manifest
  }

  /**
   * Reads the Manifest of a Package together with the blob SHA needed for conditional writes.
   *
   * @param name - Package name.
   * @returns The Manifest and its blob SHA, or `undefined` when the Registry has no such Package.
   * @throws PandaError `INVALID_MANIFEST` when the file cannot be understood.
   */
  async readManifestSnapshot(name: string): Promise<ManifestSnapshot | undefined> {
    const file = await this.#github.getFile(this.repo, manifestPath(name))
    if (file === undefined) return undefined
    return { manifest: parseManifest(file.text, name), sha: file.sha }
  }

  /**
   * Reads the Manifest of every Package in the Registry.
   *
   * Used by `panda search`, `outdated` and `upgrade`. One unreadable Manifest does not
   * hide the others: it is returned as a problem.
   *
   * @returns The Manifests sorted by Package name, and the files that could not be read.
   */
  async listManifests(): Promise<{ manifests: Manifest[]; problems: ManifestProblem[] }> {
    const files = (await this.#github.listFiles(this.repo, MANIFESTS_DIR)) ?? []
    const names = files
      .filter((file) => file.endsWith('.json'))
      .map((file) => file.slice(0, -'.json'.length))
      .sort()

    const manifests: Manifest[] = []
    const problems: ManifestProblem[] = []
    // Read in small batches: a personal Registry has few Packages, GitHub has rate limits.
    for (let start = 0; start < names.length; start += READ_CONCURRENCY) {
      const batch = names.slice(start, start + READ_CONCURRENCY)
      const results = await Promise.allSettled(batch.map((name) => this.readManifest(name)))
      results.forEach((result, index) => {
        const name = batch[index] ?? ''
        if (result.status === 'fulfilled') {
          if (result.value !== undefined) manifests.push(result.value)
        } else if (
          result.reason instanceof PandaError &&
          result.reason.code === 'INVALID_MANIFEST'
        ) {
          problems.push({ name, message: result.reason.message })
        } else {
          throw result.reason
        }
      })
    }
    return { manifests, problems }
  }

  /**
   * Stores an archive as a new Artifact and records it in the Package's Manifest.
   *
   * The Revision is chosen from the fresh Manifest and reserved by creating a GitHub Release
   * for `<name>@<version>[_<revision>]`. If another Publish already owns that Release tag,
   * this Publish never deletes the peer's Release: it advances to the next free Revision and
   * retries. If the upload itself fails, only this Publish's own newly created Release is
   * cleaned up. Writing the Manifest comes last and is what makes the Artifact visible.
   *
   * @param input - The Package, Version, content and archive file.
   * @param callbacks - Progress, attempt notification, and optional Manifest re-validation.
   * @returns The new Artifact, the updated Manifest, and whether the Package is new.
   * @throws PandaError `CONFLICT` when a foreign Release owns the tag or repeated retries still conflict.
   */
  async publishArtifact(
    input: PublishInput,
    callbacks: PublishCallbacks = {},
  ): Promise<{ artifact: Artifact; manifest: Manifest; created: boolean }> {
    let minRevision = 0
    for (let attempt = 1; attempt <= PUBLISH_ATTEMPTS; attempt++) {
      const current = await this.readManifestSnapshot(input.name)
      callbacks.validateManifest?.(current?.manifest)
      const revision = Math.max(nextRevision(current?.manifest, input.version), minRevision)
      const tag = releaseTag(input.name, input.version, revision)
      const shown = formatVersion(input.version, revision)
      const title = `${input.name} ${shown}`

      let release: Release
      try {
        release = await this.#github.createRelease(this.repo, {
          tag,
          name: title,
          body: [
            `Pandabrew Artifact of \`${input.name}\` ${shown} (${input.arch}).`,
            '',
            `Install it with \`panda install ${input.name}@${shown}\`.`,
            '',
            `SHA-256: \`${input.archive.sha256}\``,
          ].join('\n'),
        })
      } catch (error) {
        if (!(error instanceof PandaError && error.code === 'CONFLICT')) throw error
        // A Release already exists on this tag: inspect without ever deleting it.
        const existing = await this.#github.getReleaseByTag(this.repo, tag)
        if (existing !== undefined && existing.name !== title) {
          throw new PandaError(
            'CONFLICT',
            `The Release "${existing.name}" already uses the tag ${tag} in ${this.repo}, and no Publish of ${input.name} made it.`,
            { hint: 'Rename or delete that Release on GitHub, then publish again.' },
          )
        }
        // Another Publish of this Package owns this Revision (in-flight or already committed):
        // advance past it so concurrent Macs never destroy each other's Releases.
        minRevision = revision + 1
        continue
      }

      const name = assetName(input.name, input.version, revision, input.arch)
      callbacks.onAttempt?.(revision, name)
      let asset: UploadedAsset
      try {
        asset = await this.#github.uploadAsset(
          this.repo,
          release.id,
          { name, file: input.archive.file, size: input.archive.size },
          callbacks.onUpload,
        )
      } catch (error) {
        // Upload failed before any Manifest pointed here: remove only our own Release.
        await this.#cleanupOwnRelease(release.id, tag)
        throw error
      }

      const artifact: Artifact = {
        version: input.version,
        revision,
        arch: input.arch,
        publishedAt: input.now.toISOString(),
        digest: input.digest,
        apps: input.apps,
        bins: input.bins,
        asset: { id: asset.id, name, size: input.archive.size, sha256: input.archive.sha256, tag },
      }

      const { manifest, created } = await this.#commitManifest(
        input,
        artifact,
        current,
        release.id,
        callbacks.validateManifest,
      )
      return { artifact, manifest, created }
    }
    throw publishedMeanwhile(input.name)
  }

  /**
   * Removes a whole Package or one exact Artifact from the Registry, Manifest first.
   *
   * Mirrors `publishArtifact` in reverse: the Manifest is deleted or updated first so
   * `panda install` never sees a broken reference. Whole-Package and last-Artifact
   * deletions fail on `409 CONFLICT` instead of retrying over unapproved concurrent Publishes.
   * Release cleanup verifies asset ownership before deleting and skips tag deletion if
   * Release deletion fails or a replacement Release now uses the tag.
   *
   * @param input - Confirmed target, pinned SHA, and confirmed Artifacts.
   * @returns Removed Artifacts, whether the Package was deleted, remaining count, and any cleanup warnings.
   * @throws PandaError `PACKAGE_NOT_FOUND`, `VERSION_NOT_FOUND`, or `CONFLICT`.
   */
  async unpublishArtifacts(input: UnpublishInput): Promise<UnpublishRegistryResult> {
    const { removed, remainingManifest } = await this.#commitUnpublishManifest(input)
    const warnings = await this.#cleanupUnpublishedReleases(input.name, removed, remainingManifest)
    return {
      removed,
      packageRemoved: remainingManifest === undefined,
      remaining: remainingManifest?.artifacts.length ?? 0,
      warnings,
    }
  }

  /**
   * Commits the Manifest deletion or update that makes an Unpublish visible.
   */
  async #commitUnpublishManifest(
    input: UnpublishInput,
  ): Promise<{ removed: Artifact[]; remainingManifest: Manifest | undefined }> {
    if (input.deleteManifest) {
      await this.#deleteManifestFile(input)
      return { removed: input.confirmed, remainingManifest: undefined }
    }
    return this.#removeSingleArtifactFromManifest(input)
  }

  /** Deletes a Manifest file once against the confirmed SHA; never retries on conflict. */
  async #deleteManifestFile(input: UnpublishInput): Promise<void> {
    const message =
      input.target === undefined
        ? `Unpublish ${input.name}`
        : `Unpublish ${input.name} ${formatVersion(input.target.version, input.target.revision)}`
    try {
      const deleted = await this.#github.deleteFile(this.repo, manifestPath(input.name), {
        message,
        sha: input.snapshot.sha,
      })
      if (!deleted) throw packageNotFound(this.repo, input.name)
    } catch (error) {
      if (error instanceof PandaError && error.code === 'PACKAGE_NOT_FOUND') throw error
      // Never auto-retry a Manifest deletion: a concurrent Publish may have added an unapproved Artifact.
      if (error instanceof PandaError && error.code === 'CONFLICT') {
        throw changedMeanwhile(this.repo, input.name)
      }
      // Reconcile a dropped response or 502: if GitHub already deleted the Manifest, proceed to Release cleanup.
      const verified = await this.#probeManifestSnapshot(input.name)
      if (verified.known && verified.snapshot === undefined) return
      throw error
    }
  }

  /** Removes one pinned Artifact from a Manifest, retrying on 409 while the same asset remains. */
  async #removeSingleArtifactFromManifest(
    input: UnpublishInput,
  ): Promise<{ removed: Artifact[]; remainingManifest: Manifest }> {
    const target = input.target!
    const shown = formatVersion(target.version, target.revision)
    let current: ManifestSnapshot | undefined = input.snapshot
    for (let attempt = 1; ; attempt++) {
      const { removed, remaining } = this.#extractPinnedArtifact(input.name, current, target)
      try {
        await this.#github.putFile(this.repo, manifestPath(input.name), {
          text: serializeManifest(remaining),
          message: `Unpublish ${input.name} ${shown}`,
          sha: current!.sha,
        })
        return { removed: [removed], remainingManifest: remaining }
      } catch (error) {
        if (!(error instanceof PandaError && error.code === 'CONFLICT')) {
          // Reconcile a dropped response or 502: if the pinned asset is already gone, proceed to Release cleanup.
          const verified = await this.#probeManifestSnapshot(input.name)
          const gone =
            verified.known &&
            verified.snapshot !== undefined &&
            !verified.snapshot.manifest.artifacts.some((other) => other.asset.id === target.assetId)
          if (gone) return { removed: [removed], remainingManifest: verified.snapshot!.manifest }
          throw error
        }
      }
      if (attempt >= WRITE_ATTEMPTS) throw changedMeanwhile(this.repo, input.name)
      current = await this.readManifestSnapshot(input.name)
    }
  }

  /** Verifies that the target Artifact still matches the confirmed asset id and leaves ≥1 Artifact. */
  #extractPinnedArtifact(
    name: string,
    current: ManifestSnapshot | undefined,
    target: NonNullable<UnpublishInput['target']>,
  ): { removed: Artifact; remaining: Manifest } {
    if (current === undefined) throw packageNotFound(this.repo, name)
    const { removed, remaining } = removeArtifact(current.manifest, target)
    // Pin to the exact asset the user confirmed; never delete a replacement Artifact with the same Revision.
    if (removed.asset.id !== target.assetId || removed.asset.sha256 !== target.assetSha256) {
      throw new PandaError(
        'CONFLICT',
        `${name} ${formatVersion(target.version, target.revision)} was replaced in ${this.repo} while it was being unpublished.`,
        { hint: 'Run the command again.' },
      )
    }
    // Never silently widen a single-Artifact removal into deleting the whole Package on retry.
    if (remaining === undefined) throw changedMeanwhile(this.repo, name)
    return { removed, remaining }
  }

  /**
   * Deletes the GitHub Releases and git tags of unpublished Artifacts after the Manifest commit.
   *
   * Never throws on cleanup failures: the Manifest is already clean, so any leftover Release or
   * ownership mismatch is surfaced as a warning naming the exact tag.
   */
  async #cleanupUnpublishedReleases(
    name: string,
    removed: Artifact[],
    remainingManifest: Manifest | undefined,
  ): Promise<string[]> {
    const warnings: string[] = []
    const remainingTags = new Set((remainingManifest?.artifacts ?? []).map((a) => a.asset.tag))
    const byTag = groupByTag(removed)

    for (const [tag, artifacts] of byTag) {
      if (remainingTags.has(tag)) continue
      const warning = await this.#cleanupSingleTag(name, tag, artifacts)
      if (warning !== undefined) warnings.push(warning)
    }
    return warnings
  }

  /** Deletes one Release (after verifying Package tag prefix and asset ownership) and its git tag. */
  async #cleanupSingleTag(
    name: string,
    tag: string,
    artifacts: Artifact[],
  ): Promise<string | undefined> {
    if (!tagBelongsToPackage(tag, name)) {
      return `Tag "${tag}" does not belong to Package "${name}"; left untouched.`
    }
    try {
      const release = await this.#github.getReleaseByTag(this.repo, tag)
      if (release !== undefined) {
        if (!releaseMatchesArtifacts(release, artifacts)) {
          return `Release "${tag}" holds different assets than expected; left untouched.`
        }
        await this.#github.deleteRelease(this.repo, release.id)
        // Only delete the git tag when no replacement Release has attached to it in the meantime.
        const replacement = await this.#github.getReleaseByTag(this.repo, tag)
        if (replacement !== undefined) {
          return `A new Release now uses tag "${tag}"; tag left untouched.`
        }
      }
      await this.#github.deleteTag(this.repo, tag)
      return undefined
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return `Could not clean up Release "${tag}": ${detail}`
    }
  }

  /**
   * Writes the Manifest with the new Artifact: the step that makes a Publish visible.
   *
   * When the file changed under us, the write is tried again on the fresh Manifest as long as
   * nobody else took the same Version and Revision and the new baseline passes validation.
   * If a transport error hides whether GitHub applied the commit, it reconciles by reading
   * the Manifest before giving up, and never deletes the Release when the outcome is unknown.
   *
   * @returns The Manifest that was committed.
   * @throws PandaError `CONFLICT` when another Publish of the same Version finished in between.
   */
  async #commitManifest(
    input: PublishInput,
    artifact: Artifact,
    initial: ManifestSnapshot | undefined,
    releaseId: number,
    validateManifest?: (manifest: Manifest | undefined) => void,
  ): Promise<{ manifest: Manifest; created: boolean }> {
    let current = initial
    for (let attempt = 1; ; attempt++) {
      if (attempt > 1) {
        await this.#prepareRetry(
          input.name,
          initial,
          current,
          releaseId,
          artifact,
          validateManifest,
        )
      }
      const committed = await this.#tryPutManifest(input, artifact, current, releaseId)
      if (committed !== undefined) return committed

      current = await this.#refreshManifestOrRollback(input.name, releaseId, artifact.asset.tag)
      const taken = hasRevision(current?.manifest, artifact.version, artifact.revision)
      if (!taken && attempt < WRITE_ATTEMPTS) continue

      // Someone else owns this Version and Revision now, or the file keeps changing: withdraw our Release.
      if (!taken) await this.#cleanupOwnRelease(releaseId, artifact.asset.tag)
      throw publishedMeanwhile(input.name)
    }
  }

  /** Guarded retry check: blocks resurrecting a deleted Package and re-runs baseline validation. */
  async #prepareRetry(
    name: string,
    initial: ManifestSnapshot | undefined,
    current: ManifestSnapshot | undefined,
    releaseId: number,
    artifact: Artifact,
    validateManifest: ((manifest: Manifest | undefined) => void) | undefined,
  ): Promise<void> {
    // Never silently resurrect a Package that was unpublished while this upload was in flight.
    if (initial !== undefined && current === undefined) {
      await this.#cleanupOwnRelease(releaseId, artifact.asset.tag)
      throw publishedMeanwhile(name)
    }
    await this.#revalidateBeforeRetry(current?.manifest, releaseId, artifact, validateManifest)
  }

  /** Reads a fresh Manifest after a 409, withdrawing our unreferenced Release if the read itself fails. */
  async #refreshManifestOrRollback(
    name: string,
    releaseId: number,
    tag: string,
  ): Promise<ManifestSnapshot | undefined> {
    try {
      return await this.readManifestSnapshot(name)
    } catch (error) {
      await this.#cleanupOwnRelease(releaseId, tag)
      throw error
    }
  }

  /** Attempts one Manifest PUT; returns the committed result, `undefined` on 409, or reconciles errors. */
  async #tryPutManifest(
    input: PublishInput,
    artifact: Artifact,
    current: ManifestSnapshot | undefined,
    releaseId: number,
  ): Promise<{ manifest: Manifest; created: boolean } | undefined> {
    const manifest = appendArtifact(current?.manifest, input.name, input.description, artifact)
    const shown = formatVersion(artifact.version, artifact.revision)
    try {
      await this.#github.putFile(this.repo, manifestPath(input.name), {
        text: serializeManifest(manifest),
        message: `Publish ${input.name} ${shown}`,
        sha: current?.sha,
      })
      return { manifest, created: current === undefined }
    } catch (error) {
      if (error instanceof PandaError && error.code === 'CONFLICT') return undefined
      // A dropped response or 502 may follow a commit that GitHub already applied.
      const verified = await this.#probeManifestSnapshot(input.name)
      if (verified.known) {
        if (
          verified.snapshot?.manifest.artifacts.some(
            (other) => other.asset.id === artifact.asset.id,
          )
        ) {
          return { manifest: verified.snapshot.manifest, created: current === undefined }
        }
        // GitHub is reachable and definitely did not commit our Artifact: clean up our Release.
        await this.#cleanupOwnRelease(releaseId, artifact.asset.tag)
      }
      throw error
    }
  }

  /** Best-effort probe that distinguishes a confirmed Manifest read from an unreachable Registry. */
  async #probeManifestSnapshot(
    name: string,
  ): Promise<{ known: true; snapshot: ManifestSnapshot | undefined } | { known: false }> {
    try {
      return { known: true, snapshot: await this.readManifestSnapshot(name) }
    } catch {
      return { known: false }
    }
  }

  /** Re-runs baseline validation on retry, withdrawing our unreferenced Release if validation rejects it. */
  async #revalidateBeforeRetry(
    manifest: Manifest | undefined,
    releaseId: number,
    artifact: Artifact,
    validateManifest: ((manifest: Manifest | undefined) => void) | undefined,
  ): Promise<void> {
    if (validateManifest === undefined) return
    try {
      validateManifest(manifest)
    } catch (error) {
      await this.#cleanupOwnRelease(releaseId, artifact.asset.tag)
      throw error
    }
  }

  /** Best-effort removal of a Release this Publish created itself, leaving any reused tag alone. */
  async #cleanupOwnRelease(releaseId: number, tag: string): Promise<void> {
    try {
      await this.#github.deleteRelease(this.repo, releaseId)
      const replacement = await this.#github.getReleaseByTag(this.repo, tag)
      if (replacement === undefined) await this.#github.deleteTag(this.repo, tag)
    } catch {
      // Never hide the original error that triggered rollback.
    }
  }

  /**
   * Downloads the archive of an Artifact and checks it against the Manifest.
   *
   * @param artifact - The Artifact to fetch.
   * @param destination - Path of the file to write.
   * @param onProgress - Called with the bytes received so far and the expected total.
   * @throws PandaError `CHECKSUM_MISMATCH` when the downloaded file is not the one that was published.
   * @throws PandaError `GITHUB_ERROR` when the Release asset is gone.
   */
  async downloadArtifact(
    artifact: Artifact,
    destination: string,
    onProgress?: (receivedBytes: number, totalBytes: number) => void,
  ): Promise<void> {
    const report = (received: number): void => onProgress?.(received, artifact.asset.size)
    let downloaded = await this.#github.downloadAsset(
      this.repo,
      artifact.asset.id,
      destination,
      report,
    )

    // The asset id is gone (the Release was recreated by hand): find the asset by tag and name.
    if (downloaded === undefined) {
      const release = await this.#github.getReleaseByTag(this.repo, artifact.asset.tag)
      const asset = release?.assets.find((candidate) => candidate.name === artifact.asset.name)
      if (asset !== undefined)
        downloaded = await this.#github.downloadAsset(this.repo, asset.id, destination, report)
    }
    if (downloaded === undefined) {
      throw new PandaError(
        'GITHUB_ERROR',
        `The archive ${artifact.asset.name} is missing from ${this.repo}.`,
        {
          hint: `Its Release "${artifact.asset.tag}" may have been deleted. Publish the Package again.`,
        },
      )
    }

    if (downloaded.sha256 !== artifact.asset.sha256) {
      await rm(destination, { force: true })
      throw new PandaError(
        'CHECKSUM_MISMATCH',
        `The download of ${artifact.asset.name} does not match its checksum.`,
        {
          hint: 'Try again. If it keeps failing, the Release asset was changed after it was published.',
        },
      )
    }
  }
}

/** True when `tag` matches Pandabrew's current (`name@...`) or legacy (`name-...`) tag format for `name`. */
function tagBelongsToPackage(tag: string, name: string): boolean {
  return tag.startsWith(`${name}@`) || tag.startsWith(`${name}-`)
}

/** Groups Artifacts by their Release git tag so each Release is checked once. */
function groupByTag(artifacts: Artifact[]): Map<string, Artifact[]> {
  const grouped = new Map<string, Artifact[]>()
  for (const artifact of artifacts) {
    const list = grouped.get(artifact.asset.tag) ?? []
    list.push(artifact)
    grouped.set(artifact.asset.tag, list)
  }
  return grouped
}

/** True when a Release holds at least one expected asset id and no foreign assets. */
function releaseMatchesArtifacts(release: Release, artifacts: Artifact[]): boolean {
  const expectedIds = new Set(artifacts.map((artifact) => artifact.asset.id))
  return (
    release.assets.some((asset) => expectedIds.has(asset.id)) &&
    release.assets.every((asset) => expectedIds.has(asset.id))
  )
}

/** True when `manifest` already records an Artifact for `(version, revision)`. */
function hasRevision(manifest: Manifest | undefined, version: string, revision: number): boolean {
  return (
    manifest?.artifacts.some((other) => other.version === version && other.revision === revision) ??
    false
  )
}

/** The error of a Publish that lost against another Publish of the same Package. */
function publishedMeanwhile(name: string): PandaError {
  return new PandaError('CONFLICT', `Another Publish of ${name} finished at the same time.`, {
    hint: 'Run the command again.',
  })
}

/** The error of an Unpublish whose target Package does not exist in the Registry. */
function packageNotFound(repo: string, name: string): PandaError {
  return new PandaError('PACKAGE_NOT_FOUND', `${repo} has no Package "${name}".`, {
    hint: 'See what it has with `panda search`.',
  })
}

/** The error of an Unpublish that hit a concurrent Registry change. */
function changedMeanwhile(repo: string, name: string): PandaError {
  return new PandaError('CONFLICT', `${name} changed in ${repo} while it was being unpublished.`, {
    hint: 'Run the command again.',
  })
}

import { rm } from 'node:fs/promises'

import { PandaError } from '../../core/errors.ts'
import type { GitHubClient } from './github.ts'
import {
  MANIFESTS_DIR,
  appendArtifact,
  assetName,
  formatVersion,
  manifestPath,
  nextRevision,
  parseManifest,
  releaseTag,
  serializeManifest,
} from './manifest.ts'
import type { Arch, Artifact, Manifest } from './manifest.ts'

/** How many Manifests are read at the same time when listing a Registry. */
const READ_CONCURRENCY = 8
/** How often the Manifest write is tried again after someone else changed the file. */
const WRITE_ATTEMPTS = 3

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
    return (await this.#readManifestFile(name))?.manifest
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
   * The Revision is chosen here, from the Manifest as it is now. The archive goes into a new
   * GitHub Release; the Manifest commit comes last and is what makes the Artifact exist.
   * A Release left behind by an interrupted Publish of the same Version and Revision is
   * no part of any Manifest, so it is removed first.
   *
   * @param input - The Package, Version, content and archive file.
   * @param onUpload - Called with the number of bytes uploaded so far.
   * @returns The new Artifact, the updated Manifest, and whether the Package is new.
   * @throws PandaError `CONFLICT` when another Publish of the same Version finished in between.
   */
  async publishArtifact(
    input: PublishInput,
    onUpload?: (sentBytes: number) => void,
  ): Promise<{ artifact: Artifact; manifest: Manifest; created: boolean }> {
    const current = await this.#readManifestFile(input.name)
    const revision = nextRevision(current?.manifest, input.version)
    const tag = releaseTag(input.name, input.version, revision)
    const shown = formatVersion(input.version, revision)

    // What an interrupted Publish of this Revision left behind: nothing refers to it.
    const title = `${input.name} ${shown}`
    const leftover = await this.#github.getReleaseByTag(this.repo, tag)
    if (leftover !== undefined) {
      // Only a Release that a Publish of this Package made is ours to delete.
      if (leftover.name !== title) {
        throw new PandaError(
          'CONFLICT',
          `The Release "${leftover.name}" already uses the tag ${tag} in ${this.repo}, and no Publish of ${input.name} made it.`,
          { hint: 'Rename or delete that Release on GitHub, then publish again.' },
        )
      }
      // The Manifest may have gained this Revision since it was read: then the Release
      // holds a published Artifact and is no leftover.
      const fresh = await this.#readManifestFile(input.name)
      const published = fresh?.manifest.artifacts.some(
        (other) => other.version === input.version && other.revision === revision,
      )
      if (published) throw publishedMeanwhile(input.name)
      await this.#github.deleteRelease(this.repo, leftover.id)
      await this.#github.deleteTag(this.repo, tag)
    }

    const release = await this.#github.createRelease(this.repo, {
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
    const name = assetName(input.name, input.version, revision, input.arch)
    const asset = await this.#github.uploadAsset(
      this.repo,
      release.id,
      { name, file: input.archive.file, size: input.archive.size },
      onUpload,
    )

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

    const manifest = await this.#commitManifest(input, artifact, current, release.id)
    return { artifact, manifest, created: current === undefined }
  }

  /**
   * Writes the Manifest with the new Artifact: the step that makes a Publish visible.
   *
   * When the file changed under us, the write is tried again on the fresh Manifest as long as
   * nobody else took the same Version and Revision. Our Release is unreferenced until the
   * write succeeds, so giving up only has to delete it.
   *
   * @returns The Manifest that was committed.
   * @throws PandaError `CONFLICT` when another Publish of the same Version finished in between.
   */
  async #commitManifest(
    input: PublishInput,
    artifact: Artifact,
    initial: { manifest: Manifest; sha: string } | undefined,
    releaseId: number,
  ): Promise<Manifest> {
    const shown = formatVersion(artifact.version, artifact.revision)
    let current = initial
    for (let attempt = 1; ; attempt++) {
      const manifest = appendArtifact(current?.manifest, input.name, input.description, artifact)
      try {
        await this.#github.putFile(this.repo, manifestPath(input.name), {
          text: serializeManifest(manifest),
          message: `Publish ${input.name} ${shown}`,
          sha: current?.sha,
        })
        return manifest
      } catch (error) {
        if (!(error instanceof PandaError && error.code === 'CONFLICT')) throw error
      }

      // The Manifest changed under us: decide again on the fresh one.
      current = await this.#readManifestFile(input.name)
      const taken =
        current?.manifest.artifacts.some(
          (other) => other.version === artifact.version && other.revision === artifact.revision,
        ) ?? false
      if (!taken && attempt < WRITE_ATTEMPTS) continue

      // Someone else owns this Version and Revision now, or the file keeps changing: withdraw our Release.
      if (!taken) {
        await this.#github.deleteRelease(this.repo, releaseId)
        await this.#github.deleteTag(this.repo, artifact.asset.tag)
      }
      throw publishedMeanwhile(input.name)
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

  /** Reads a Manifest together with the blob SHA that an update has to name. */
  async #readManifestFile(name: string): Promise<{ manifest: Manifest; sha: string } | undefined> {
    const file = await this.#github.getFile(this.repo, manifestPath(name))
    if (file === undefined) return undefined
    return { manifest: parseManifest(file.text, name), sha: file.sha }
  }
}

/** The error of a Publish that lost against another Publish of the same Package. */
function publishedMeanwhile(name: string): PandaError {
  return new PandaError('CONFLICT', `Another Publish of ${name} finished at the same time.`, {
    hint: 'Run the command again.',
  })
}

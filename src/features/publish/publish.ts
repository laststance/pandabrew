import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import path from 'node:path'

import { PandaError } from '../../core/errors.ts'
import { removeStaleWork, samePlace } from '../../core/fs.ts'
import type { PandaPaths } from '../../core/paths.ts'
import { requireConsent } from '../../core/prompter.ts'
import type { Prompter } from '../../core/prompter.ts'
import type { Reporter } from '../../core/reporter.ts'
import { createArchive } from '../artifact/archive.ts'
import { inspectSources } from '../artifact/inspect.ts'
import type { Sources } from '../artifact/inspect.ts'
import type { ReceiptStore } from '../install/receipts.ts'
import {
  artifactRef,
  assertPackageName,
  assertVersion,
  derivePackageName,
  formatVersion,
  nextRevision,
  selectArtifact,
} from '../registry/manifest.ts'
import type { Arch, Artifact, ArtifactRef, HostArch, Manifest } from '../registry/manifest.ts'
import type { Registry } from '../registry/registry.ts'

/** Everything a Publish needs from the outside. */
export type PublishContext = {
  paths: PandaPaths
  registry: Registry
  receipts: ReceiptStore
  reporter: Reporter
  /** `undefined` when nobody can answer a question; then `--force` is required instead. */
  prompter: Prompter | undefined
  now: () => Date
}

/** The flags of `panda publish`. */
export type PublishOptions = {
  /** Package name; derived from the first App or Bin when left out. */
  name?: string | undefined
  /** Version; read from the first App, or kept from the latest Artifact, when left out. */
  version?: string | undefined
  /** Replaces the Package's description. */
  description?: string | undefined
  /** Only report what would be published. */
  dryRun: boolean
  /** Publish without asking, even when an App or Bin of the Package is left out. */
  force: boolean
}

/** What `panda publish` did or would do. */
export type PublishOutcome = ArtifactRef & {
  name: string
  arch: Arch
  /** `unchanged`: the content is already the latest Artifact, nothing was uploaded. */
  status: 'published' | 'unchanged' | 'dry-run'
  /** Whether the Registry had no such Package before. */
  newPackage: boolean
  apps: string[]
  bins: string[]
  /**
   * Apps and Bins of the latest Artifact that this one leaves out. An upgrade removes them
   * from every Mac, so a Publish names them and asks before it goes ahead.
   */
  dropped: { apps: string[]; bins: string[] }
  /** Size of the archive; for a dry run, the size of the files before compression. */
  bytes: number
  registry: string
  /** Whether this Mac now has a Receipt for the Package because its Apps were published from where they are installed. */
  recordedAsInstalled: boolean
}

/**
 * Publishes locally built Apps and Bins to the Registry as a new Artifact of a Package.
 *
 * Pandabrew does not build anything: the paths point at finished build output. The
 * Version comes from the App unless given, and publishing the same Version again raises
 * the Revision. Content that is already the latest Artifact is not published twice.
 * When the Apps were published straight from the folder Pandabrew installs to, this Mac
 * gets a Receipt, so the same build is not installed over itself later.
 *
 * @param context - Registry, Receipts and reporting.
 * @param inputs - Paths of `.app` bundles and executable files.
 * @param options - Name, Version, description and dry run.
 * @returns What was published, or what would be.
 * @throws PandaError `INVALID_INPUT` when the paths, the name or the Version cannot be used.
 *
 * @example
 * ```ts
 * await publishPackage(context, ['release/mac-arm64/Rnote.app'], { dryRun: false })
 * ```
 */
export async function publishPackage(
  context: PublishContext,
  inputs: string[],
  options: PublishOptions,
): Promise<PublishOutcome> {
  const { reporter, registry } = context
  const sources = await inspectSources(inputs)
  const firstFile = sources.apps[0]?.name ?? sources.bins[0]?.name ?? ''
  const name =
    options.name === undefined ? derivePackageName(firstFile) : assertPackageName(options.name)

  const manifest = await registry.readManifest(name)
  const latest = manifest?.artifacts.at(-1)
  const version = options.version ?? sources.apps[0]?.version ?? latest?.version
  if (version === undefined) {
    throw new PandaError('INVALID_INPUT', `${name} has no Version yet.`, {
      hint: 'Pass one with --version, for example `--version 1.0.0`.',
    })
  }
  assertVersion(version)

  // What the Macs this build runs on have now: the Artifact an Install on each of them picks.
  // Anything the new Artifact leaves out disappears from those Macs only, so the comparison
  // is per architecture, not with whatever was published last for any architecture.
  const hosts: HostArch[] = sources.arch === 'universal' ? ['arm64', 'x64'] : [sources.arch]
  const perHost = hosts.map((host) => currentArtifact(manifest, host))

  const outcome = {
    name,
    arch: sources.arch,
    newPackage: manifest === undefined,
    apps: sources.apps.map((app) => app.name),
    bins: sources.bins.map((bin) => bin.name),
    registry: registry.repo,
    dropped: findDropped(perHost, sources),
  }

  // The same files under the same Version are already what every Mac this build runs on has.
  const current = perHost[0]
  if (
    current !== undefined &&
    perHost.every(
      (held) => held !== undefined && held.digest === sources.digest && held.version === version,
    )
  ) {
    const recorded = options.dryRun ? false : await recordIfInPlace(context, name, current, sources)
    reporter.note(
      `${name} ${formatVersion(version, current.revision)} is already the latest Artifact; nothing to publish`,
    )
    return {
      ...outcome,
      ...artifactRef(version, current.revision),
      status: 'unchanged',
      bytes: current.asset.size,
      recordedAsInstalled: recorded,
    }
  }

  const revision = nextRevision(manifest, version)
  const shown = formatVersion(version, revision)
  await confirmDropped(context, name, shown, outcome.dropped, options)
  if (options.dryRun) {
    reporter.note(`Would publish ${name} ${shown} (${sources.arch}) to ${registry.repo}`)
    return {
      ...outcome,
      ...artifactRef(version, revision),
      status: 'dry-run',
      bytes: sources.totalBytes,
      recordedAsInstalled: false,
    }
  }

  reporter.step(`Publishing ${name} ${shown} to ${registry.repo}`)
  await mkdir(context.paths.tmpDir, { recursive: true })
  await removeStaleWork(context.paths.tmpDir, context.now())
  const work = await mkdtemp(path.join(context.paths.tmpDir, 'publish-'))
  try {
    const file = path.join(work, `${name}.tar.zst`)
    const packing = reporter.progress(
      `Packed ${[...outcome.apps, ...outcome.bins].join(', ')}`,
      sources.totalBytes,
    )
    const archive = await createArchive(
      [...sources.apps, ...sources.bins].map((source) => source.path),
      file,
      (packed) => packing.update(packed),
    )
    packing.finish()

    let uploading: ReturnType<Reporter['progress']> | undefined
    const approvedDroppedApps = new Set(outcome.dropped.apps.map(normalizePlace))
    const approvedDroppedBins = new Set(outcome.dropped.bins.map(normalizePlace))
    const published = await registry.publishArtifact(
      {
        name,
        version,
        description: options.description,
        arch: sources.arch,
        digest: sources.digest,
        apps: outcome.apps,
        bins: outcome.bins,
        archive: { file, ...archive },
        now: context.now(),
        expectedExisting: manifest !== undefined,
      },
      {
        onAttempt(_actualRevision, assetFileName) {
          uploading = reporter.progress(`Uploaded ${assetFileName}`, archive.size)
        },
        onUpload(sent) {
          uploading?.update(sent)
        },
        // Refuse to silently drop Apps or Bins introduced by a concurrent Publish after consent ran.
        validateManifest: options.force
          ? undefined
          : (freshManifest) => {
              const freshDropped = findDropped(
                hosts.map((host) => currentArtifact(freshManifest, host)),
                sources,
              )
              const newlyDropped = [
                ...freshDropped.apps.filter((app) => !approvedDroppedApps.has(normalizePlace(app))),
                ...freshDropped.bins.filter((bin) => !approvedDroppedBins.has(normalizePlace(bin))),
              ]
              if (newlyDropped.length > 0) {
                throw new PandaError(
                  'CONFLICT',
                  `Another Publish of ${name} added ${newlyDropped.join(', ')} while this one was uploading.`,
                  { hint: 'Run the command again.' },
                )
              }
            },
      },
    )
    uploading?.finish()

    const recorded = await recordIfInPlace(context, name, published.artifact, sources)
    const final = formatVersion(published.artifact.version, published.artifact.revision)
    reporter.success(
      `${name} ${final} published${recorded ? ' and recorded as installed on this Mac' : ''}`,
    )
    return {
      ...outcome,
      newPackage: published.created,
      ...artifactRef(published.artifact.version, published.artifact.revision),
      status: 'published',
      bytes: archive.size,
      recordedAsInstalled: recorded,
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

/** The Artifact an Install on such a Mac would get now; `undefined` when none runs on it yet. */
function currentArtifact(manifest: Manifest | undefined, host: HostArch): Artifact | undefined {
  if (manifest === undefined) return undefined
  try {
    return selectArtifact(manifest, {}, host)
  } catch {
    // Nothing published yet that runs on this architecture.
    return undefined
  }
}

/** Normalizes App and Bin names the same way as `samePlace` for Unicode-safe set lookups. */
function normalizePlace(name: string): string {
  return name.normalize('NFC').toLowerCase()
}

/** Names what the Macs this build runs on have and the new Artifact leaves out. */
function findDropped(
  perHost: (Artifact | undefined)[],
  sources: Sources,
): PublishOutcome['dropped'] {
  const held = perHost.filter((current) => current !== undefined)
  return {
    apps: [...new Set(held.flatMap((current) => current.apps))].filter(
      (app) => !sources.apps.some((kept) => samePlace(kept.name, app)),
    ),
    bins: [...new Set(held.flatMap((current) => current.bins))].filter(
      (bin) => !sources.bins.some((kept) => samePlace(kept.name, bin)),
    ),
  }
}

/**
 * Says what a Publish leaves out of the Package and, unless it is a dry run, asks before going on.
 *
 * What the latest Artifact held and the new one does not disappears from every Mac on its
 * next upgrade, so leaving it out has to be a decision, not an oversight.
 *
 * @throws PandaError `NEEDS_FORCE` when nobody can be asked, `CANCELLED` when the answer is no.
 */
async function confirmDropped(
  context: PublishContext,
  name: string,
  shown: string,
  dropped: PublishOutcome['dropped'],
  options: PublishOptions,
): Promise<void> {
  const leftOut = [...dropped.apps, ...dropped.bins].join(', ')
  if (leftOut === '') return
  context.reporter.warn(
    `${leftOut} is no longer part of ${name}: an upgrade removes it from every Mac`,
  )
  if (options.dryRun) return
  await requireConsent(context.prompter, options.force, {
    question: `Publish ${name} ${shown} without ${leftOut}?`,
    refusal: `This Publish leaves ${leftOut} out of ${name}; an upgrade would remove it from every Mac.`,
  })
}

/**
 * Writes a Receipt when the published Apps already sit where Pandabrew would install them.
 *
 * Publishing `/Applications/Rnote.app` means this Mac runs exactly that Artifact; without a
 * Receipt the next `panda install rnote` would ask to replace the App with itself.
 * A Package with Bins is never recorded: their files are not where an Install puts them.
 * A Receipt that names anything else (a Bin, another App) is left as it is: writing over
 * it would forget files that only the next `panda upgrade` can remove properly.
 *
 * @returns Whether a Receipt was written.
 */
async function recordIfInPlace(
  context: PublishContext,
  name: string,
  artifact: Artifact,
  sources: Sources,
): Promise<boolean> {
  if (sources.apps.length === 0 || sources.bins.length > 0) return false
  // The sources have their symlinks resolved, so the install folder needs the same.
  const appDir = await realpath(context.paths.appDir).catch(() => context.paths.appDir)
  if (!sources.apps.every((app) => app.path === path.join(appDir, app.name))) return false

  const apps = sources.apps.map((app) => ({
    name: app.name,
    path: path.join(context.paths.appDir, app.name),
  }))
  // An App that belongs to another Package stays that Package's.
  const others = (await context.receipts.list()).filter((other) => other.name !== name)
  const taken = others.some((other) =>
    other.apps.some((owned) => apps.some((app) => samePlace(app.path, owned.path))),
  )
  if (taken) return false
  // What this Package had installed besides these Apps must not drop out of the Receipt.
  const current = await context.receipts.read(name)
  const forgotten =
    current !== undefined &&
    (current.bins.length > 0 ||
      current.apps.some((owned) => !apps.some((app) => samePlace(app.path, owned.path))))
  if (forgotten) return false

  await context.receipts.write({
    schemaVersion: 1,
    name,
    version: artifact.version,
    revision: artifact.revision,
    arch: artifact.arch,
    digest: artifact.digest,
    registry: context.registry.repo,
    installedAt: context.now().toISOString(),
    apps,
    bins: [],
  })
  return true
}

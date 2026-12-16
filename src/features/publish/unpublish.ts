import { PandaError } from '../../core/errors.ts'
import { requireConsent } from '../../core/prompter.ts'
import type { Prompter } from '../../core/prompter.ts'
import type { Reporter } from '../../core/reporter.ts'
import type { ReceiptStore } from '../install/receipts.ts'
import { artifactRef, formatVersion, removeArtifact } from '../registry/manifest.ts'
import type { Arch, Artifact, ArtifactRef, PackageSpec } from '../registry/manifest.ts'
import type { Registry } from '../registry/registry.ts'

/** Everything an Unpublish needs from the outside. */
export type UnpublishContext = {
  registry: Registry
  receipts: ReceiptStore
  reporter: Reporter
  /** `undefined` when nobody can answer a question; then `--force` is required instead. */
  prompter: Prompter | undefined
}

/** The flags of `panda unpublish`. */
export type UnpublishOptions = {
  /** Only report what would be unpublished without changing the Registry. */
  dryRun: boolean
  /** Delete from the Registry without asking. */
  force: boolean
}

/** One Artifact removed (or planned for removal) by `panda unpublish`. */
export type UnpublishedArtifact = ArtifactRef & {
  arch: Arch
  size: number
  tag: string
}

/** What `panda unpublish` removed or would remove for one target spec. */
export type UnpublishOutcome = {
  name: string
  registry: string
  status: 'unpublished' | 'dry-run'
  /** True when the Package's Manifest file was (or would be) deleted. */
  packageRemoved: boolean
  /** Removed Artifacts, each carrying `version`, `revision` and `artifact`. */
  removed: UnpublishedArtifact[]
  /** Number of Artifacts left in the Manifest after removal (`0` when `packageRemoved` is true). */
  remaining: number
  /** Non-fatal cleanup warnings (for example a Release or tag that could not be deleted). */
  warnings: string[]
  /** True when this Mac currently has a Receipt for this Package. */
  installedLocally: boolean
  /** True when the local install itself is affected (Package removed or its installed Artifact removed). */
  installedAffected: boolean
}

/**
 * Removes a Package or one exact Artifact from the Registry.
 *
 * Called by `panda unpublish`. Always modifies or deletes the Manifest first so other Macs
 * never see a dangling Release reference, then removes matching Releases and git tags using
 * each Artifact's recorded `asset.tag`. Never touches local `/Applications`, Bin links or Receipts.
 *
 * @param context - Registry, Receipts, reporting and prompting.
 * @param spec - `name` for the whole Package, or `name@version[_revision]` for one exact Artifact.
 * @param options - Dry run and `--force`.
 * @returns What was unpublished, or what would be.
 * @throws PandaError `PACKAGE_NOT_FOUND`, `VERSION_NOT_FOUND`, `NEEDS_FORCE`, `CANCELLED`, or `CONFLICT`.
 *
 * @example
 * ```ts
 * await unpublishPackage(context, { name: 'tableminus' }, { dryRun: false, force: true })
 * ```
 */
export async function unpublishPackage(
  context: UnpublishContext,
  spec: PackageSpec,
  options: UnpublishOptions,
): Promise<UnpublishOutcome> {
  const { registry, receipts, reporter, prompter } = context
  const snapshot = await registry.readManifestSnapshot(spec.name)
  if (snapshot === undefined) {
    throw new PandaError('PACKAGE_NOT_FOUND', `${registry.repo} has no Package "${spec.name}".`, {
      hint: 'See what it has with `panda search`.',
    })
  }

  const { manifest } = snapshot
  const exactTarget =
    spec.version === undefined ? undefined : { version: spec.version, revision: spec.revision ?? 0 }

  let plannedArtifacts: Artifact[]
  let deleteManifest: boolean
  let remainingCount: number
  if (exactTarget === undefined) {
    plannedArtifacts = manifest.artifacts
    deleteManifest = true
    remainingCount = 0
  } else {
    const split = removeArtifact(manifest, exactTarget)
    plannedArtifacts = [split.removed]
    deleteManifest = split.remaining === undefined
    remainingCount = split.remaining?.artifacts.length ?? 0
  }

  const receipt = await receipts.read(spec.name)
  const installedLocally = receipt !== undefined
  const installedAffected =
    receipt !== undefined &&
    (deleteManifest ||
      plannedArtifacts.some(
        (artifact) =>
          artifact.version === receipt.version && artifact.revision === receipt.revision,
      ))

  if (options.dryRun) {
    const label = describeTarget(spec.name, exactTarget, plannedArtifacts.length, deleteManifest)
    reporter.note(`Would unpublish ${label} from ${registry.repo}`)
    return {
      name: spec.name,
      registry: registry.repo,
      status: 'dry-run',
      packageRemoved: deleteManifest,
      removed: plannedArtifacts.map(toUnpublishedArtifact),
      remaining: remainingCount,
      warnings: [],
      installedLocally,
      installedAffected,
    }
  }

  await confirmUnpublish(prompter, options.force, {
    name: spec.name,
    repo: registry.repo,
    exactTarget,
    count: plannedArtifacts.length,
    deleteManifest,
  })

  const stepLabel =
    exactTarget === undefined
      ? `${spec.name} (${plural(plannedArtifacts.length, 'Artifact')})`
      : `${spec.name} ${formatVersion(exactTarget.version, exactTarget.revision)}`
  reporter.step(`Unpublishing ${stepLabel} from ${registry.repo}`)

  const single = plannedArtifacts[0]!
  const result = await registry.unpublishArtifacts({
    name: spec.name,
    snapshot,
    target:
      exactTarget === undefined
        ? undefined
        : {
            version: exactTarget.version,
            revision: exactTarget.revision,
            assetId: single.asset.id,
            assetSha256: single.asset.sha256,
          },
    deleteManifest,
    confirmed: plannedArtifacts,
  })

  reporter.done(
    result.packageRemoved
      ? `Removed packages/${spec.name}.json`
      : `Updated packages/${spec.name}.json (${plural(result.remaining, 'Artifact')} left)`,
  )
  for (const warning of result.warnings) reporter.warn(warning)
  if (installedAffected) {
    reporter.note(
      `${spec.name} is still installed on this Mac; remove it with \`panda uninstall ${spec.name}\``,
    )
  }
  const doneLabel = result.packageRemoved
    ? `${spec.name} unpublished from ${registry.repo}`
    : `${spec.name} ${formatVersion(single.version, single.revision)} unpublished from ${registry.repo}`
  reporter.success(doneLabel)

  return {
    name: spec.name,
    registry: registry.repo,
    status: 'unpublished',
    packageRemoved: result.packageRemoved,
    removed: result.removed.map(toUnpublishedArtifact),
    remaining: result.remaining,
    warnings: result.warnings,
    installedLocally,
    installedAffected,
  }
}

/** Projects a Manifest Artifact into the structured output shape of `panda unpublish`. */
function toUnpublishedArtifact(artifact: Artifact): UnpublishedArtifact {
  return {
    ...artifactRef(artifact.version, artifact.revision),
    arch: artifact.arch,
    size: artifact.asset.size,
    tag: artifact.asset.tag,
  }
}

/** Asks before permanently deleting Manifest entries, Releases and git tags from the Registry. */
async function confirmUnpublish(
  prompter: Prompter | undefined,
  force: boolean,
  info: {
    name: string
    repo: string
    exactTarget: { version: string; revision: number } | undefined
    count: number
    deleteManifest: boolean
  },
): Promise<void> {
  const { name, repo, exactTarget, count, deleteManifest } = info
  const targetLabel = describeTarget(name, exactTarget, count, deleteManifest)
  const releaseWord = count === 1 ? 'Release' : 'Releases'
  const objects = deleteManifest ? `its Manifest and ${releaseWord}` : 'its Release'
  await requireConsent(prompter, force, {
    question: `Unpublish ${targetLabel} from ${repo}? This permanently deletes ${objects} and cannot be undone.`,
    refusal: `Unpublishing ${targetLabel} permanently deletes ${objects} from ${repo}.`,
    hint: 'Run the command again with --force to go ahead, or inspect first with --dry-run.',
  })
}

/** Human-readable target label shared by prompts, refusal messages and dry-run notes. */
function describeTarget(
  name: string,
  exactTarget: { version: string; revision: number } | undefined,
  count: number,
  deleteManifest: boolean,
): string {
  if (exactTarget === undefined) return `${name} (${plural(count, 'Artifact')})`
  const shown = formatVersion(exactTarget.version, exactTarget.revision)
  return deleteManifest
    ? `${name} ${shown} (the last Artifact, removing the Package)`
    : `${name} ${shown}`
}

function plural(count: number, word: string): string {
  return count === 1 ? `1 ${word}` : `${count} ${word}s`
}

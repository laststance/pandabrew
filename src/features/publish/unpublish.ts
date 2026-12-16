import { PandaError } from '../../core/errors.ts'
import { requireConsent } from '../../core/prompter.ts'
import type { Prompter } from '../../core/prompter.ts'
import type { Reporter } from '../../core/reporter.ts'
import type { ReceiptStore } from '../install/receipts.ts'
import { artifactRef, formatVersion, removeArtifact } from '../registry/manifest.ts'
import type { Arch, Artifact, ArtifactRef, Manifest, PackageSpec } from '../registry/manifest.ts'
import type { ManifestSnapshot, Registry } from '../registry/registry.ts'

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
  const snapshot = await context.registry.readManifestSnapshot(spec.name)
  const { outcome } = await unpublishFromSnapshot(context, spec, options, snapshot)
  return outcome
}

/**
 * Unpublishes a list of Package or Artifact specs in order after checking for overlaps.
 *
 * Called by `panda unpublish`. Rejects duplicate or overlapping specs (such as
 * `tableminus` alongside `tableminus@1.0.0`) before mutating the Registry. During
 * `--dry-run`, simulates each removal against the updated in-memory Manifest so
 * removing the last two Artifacts of a Package accurately reports Package deletion.
 *
 * @param context - Registry, Receipts, reporting and prompting.
 * @param specs - Parsed Package or Artifact targets.
 * @param options - Dry run and `--force`.
 * @returns One outcome per target in argument order.
 * @throws PandaError `INVALID_INPUT` when two targets overlap.
 */
export async function unpublishPackages(
  context: UnpublishContext,
  specs: PackageSpec[],
  options: UnpublishOptions,
): Promise<UnpublishOutcome[]> {
  assertDistinctTargets(specs)
  const outcomes: UnpublishOutcome[] = []
  const simulated = new Map<string, Manifest | undefined>()

  for (const spec of specs) {
    if (!options.dryRun) {
      outcomes.push(await unpublishPackage(context, spec, options))
      continue
    }
    const snapshot = await resolveDryRunSnapshot(context.registry, spec.name, simulated)
    const { outcome, nextManifest } = await unpublishFromSnapshot(context, spec, options, snapshot)
    simulated.set(spec.name, nextManifest)
    outcomes.push(outcome)
  }
  return outcomes
}

/** Runs one unpublish against a loaded (or dry-run simulated) Manifest snapshot. */
async function unpublishFromSnapshot(
  context: UnpublishContext,
  spec: PackageSpec,
  options: UnpublishOptions,
  snapshot: ManifestSnapshot | undefined,
): Promise<{ outcome: UnpublishOutcome; nextManifest: Manifest | undefined }> {
  const { registry, receipts, reporter, prompter } = context
  if (snapshot === undefined) {
    throw new PandaError('PACKAGE_NOT_FOUND', `${registry.repo} has no Package "${spec.name}".`, {
      hint: 'See what it has with `panda search`.',
    })
  }

  const exactTarget =
    spec.version === undefined ? undefined : { version: spec.version, revision: spec.revision ?? 0 }
  const plan = planRemoval(snapshot.manifest, exactTarget)
  const local = await checkLocalInstall(
    receipts,
    spec.name,
    registry.repo,
    plan.deleteManifest,
    plan.plannedArtifacts,
  )

  if (options.dryRun) {
    const label = describeTarget(
      spec.name,
      exactTarget,
      plan.plannedArtifacts.length,
      plan.deleteManifest,
    )
    reporter.note(`Would unpublish ${label} from ${registry.repo}`)
    return {
      outcome: {
        name: spec.name,
        registry: registry.repo,
        status: 'dry-run',
        packageRemoved: plan.deleteManifest,
        removed: plan.plannedArtifacts.map(toUnpublishedArtifact),
        remaining: plan.remainingCount,
        warnings: [],
        ...local,
      },
      nextManifest: plan.remainingManifest,
    }
  }

  await confirmUnpublish(prompter, options.force, {
    name: spec.name,
    repo: registry.repo,
    exactTarget,
    count: plan.plannedArtifacts.length,
    deleteManifest: plan.deleteManifest,
  })

  const stepLabel =
    exactTarget === undefined
      ? `${spec.name} (${plural(plan.plannedArtifacts.length, 'Artifact')})`
      : `${spec.name} ${formatVersion(exactTarget.version, exactTarget.revision)}`
  reporter.step(`Unpublishing ${stepLabel} from ${registry.repo}`)

  const single = plan.plannedArtifacts[0]!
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
    deleteManifest: plan.deleteManifest,
    confirmed: plan.plannedArtifacts,
  })

  reportUnpublishResult(reporter, spec.name, registry.repo, single, result, local.installedAffected)

  return {
    outcome: {
      name: spec.name,
      registry: registry.repo,
      status: 'unpublished',
      packageRemoved: result.packageRemoved,
      removed: result.removed.map(toUnpublishedArtifact),
      remaining: result.remaining,
      warnings: result.warnings,
      ...local,
    },
    nextManifest: plan.remainingManifest,
  }
}

/** Splits a Manifest into the Artifacts to remove and the remaining Manifest (if any). */
function planRemoval(
  manifest: Manifest,
  exactTarget: { version: string; revision: number } | undefined,
): {
  plannedArtifacts: Artifact[]
  deleteManifest: boolean
  remainingManifest: Manifest | undefined
  remainingCount: number
} {
  if (exactTarget === undefined) {
    return {
      plannedArtifacts: manifest.artifacts,
      deleteManifest: true,
      remainingManifest: undefined,
      remainingCount: 0,
    }
  }
  const split = removeArtifact(manifest, exactTarget)
  return {
    plannedArtifacts: [split.removed],
    deleteManifest: split.remaining === undefined,
    remainingManifest: split.remaining,
    remainingCount: split.remaining?.artifacts.length ?? 0,
  }
}

/** Checks whether this Mac has a Receipt from the same Registry affected by this removal. */
async function checkLocalInstall(
  receipts: ReceiptStore,
  name: string,
  repo: string,
  deleteManifest: boolean,
  plannedArtifacts: Artifact[],
): Promise<{ installedLocally: boolean; installedAffected: boolean }> {
  const receipt = await receipts.read(name)
  const installedLocally = receipt !== undefined && receipt.registry === repo
  const installedAffected =
    installedLocally &&
    (deleteManifest ||
      plannedArtifacts.some(
        (artifact) =>
          artifact.version === receipt.version &&
          artifact.revision === receipt.revision &&
          artifact.digest === receipt.digest,
      ))
  return { installedLocally, installedAffected }
}

/** Reports post-commit unpublish status, warnings and local-install reminder through `Reporter`. */
function reportUnpublishResult(
  reporter: Reporter,
  name: string,
  repo: string,
  single: Artifact,
  result: { packageRemoved: boolean; remaining: number; warnings: string[] },
  installedAffected: boolean,
): void {
  reporter.done(
    result.packageRemoved
      ? `Removed packages/${name}.json`
      : `Updated packages/${name}.json (${plural(result.remaining, 'Artifact')} left)`,
  )
  for (const warning of result.warnings) reporter.warn(warning)
  if (installedAffected) {
    reporter.note(
      `${name} is still installed on this Mac; remove it with \`panda uninstall ${name}\``,
    )
  }
  const doneLabel = result.packageRemoved
    ? `${name} unpublished from ${repo}`
    : `${name} ${formatVersion(single.version, single.revision)} unpublished from ${repo}`
  reporter.success(doneLabel)
}

/** Reads the live Manifest once per Package during `--dry-run`, reusing simulated state after that. */
async function resolveDryRunSnapshot(
  registry: Registry,
  name: string,
  simulated: Map<string, Manifest | undefined>,
): Promise<ManifestSnapshot | undefined> {
  if (!simulated.has(name)) return registry.readManifestSnapshot(name)
  const manifest = simulated.get(name)
  return manifest === undefined ? undefined : { manifest, sha: 'dry-run' }
}

/** Rejects duplicate or overlapping unpublish targets in one command before mutating the Registry. */
function assertDistinctTargets(specs: PackageSpec[]): void {
  const wholePackages = new Set<string>()
  const artifacts = new Set<string>()
  for (const spec of specs) {
    if (spec.version === undefined) {
      if (
        wholePackages.has(spec.name) ||
        [...artifacts].some((key) => key.startsWith(`${spec.name}@`))
      ) {
        throw new PandaError(
          'INVALID_INPUT',
          `"${spec.name}" is listed more than once or overlaps with a specific Artifact.`,
          { hint: 'Pass either the Package name once or distinct package@artifact targets.' },
        )
      }
      wholePackages.add(spec.name)
      continue
    }
    const key = `${spec.name}@${formatVersion(spec.version, spec.revision ?? 0)}`
    if (wholePackages.has(spec.name) || artifacts.has(key)) {
      throw new PandaError('INVALID_INPUT', `"${key}" is already covered by another argument.`, {
        hint: 'Pass either the Package name once or distinct package@artifact targets.',
      })
    }
    artifacts.add(key)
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

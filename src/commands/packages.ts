import { z } from 'incur'

import { PandaError, errorMessage } from '../core/errors.ts'
import {
  findOutdated,
  installPackage,
  uninstallPackage,
  upgradePackages,
} from '../features/install/install.ts'
import type {
  InstallOutcome,
  UninstallOutcome,
  UpgradeOutcome,
} from '../features/install/install.ts'
import { parsePackageSpec } from '../features/registry/manifest.ts'
import { isSelfUpdateDisabled, updateSelf } from '../features/self-update/self-update.ts'
import type { SelfUpdateOutcome } from '../features/self-update/self-update.ts'
import { isUpdateCheckRecent, recordUpdateCheck } from '../features/self-update/update-check.ts'
import {
  installContext,
  localContext,
  lookupToken,
  openRegistry,
  runCommand,
  selfUpdateContext,
} from './runtime.ts'
import type { PandaCli, Runtime, TokenLookup } from './runtime.ts'

const force = z
  .boolean()
  .optional()
  .describe(
    'Do not ask: replace files Pandabrew did not install, quit running Apps (ending one that stays open), reinstall',
  )

/**
 * Adds `panda install`, `update`, `upgrade` and `uninstall`.
 *
 * Called once by `createCli`. These are the commands that change what is on this Mac.
 *
 * @param cli - The root CLI.
 */
export function registerPackageCommands(cli: PandaCli): void {
  cli.command('install', {
    description:
      'Install Packages from the Registry: Apps go to /Applications, Bins onto your PATH',
    args: z.object({
      packages: z
        .array(z.string())
        .min(1)
        .describe('Package names; add @version or @version_revision for an older Artifact'),
    }),
    options: z.object({ force }),
    alias: { force: 'f' },
    examples: [
      { args: { packages: ['tableminus'] }, description: 'Install the latest Artifact' },
      { args: { packages: ['tableminus@1.0.0_1'] }, description: 'Install one exact Artifact' },
    ],
    run: (c) =>
      runCommand(c, async (runtime) => {
        const specs = c.args.packages.map(parsePackageSpec)
        const context = installContext(runtime, await openRegistry(runtime))
        const packages: InstallOutcome[] = []
        // One after the other: each may ask a question.
        for (const spec of specs)
          packages.push(await installPackage(context, spec, { force: c.options.force ?? false }))
        return { packages }
      }),
  })

  cli.command('update', {
    description: 'Update Pandabrew itself; installed Packages stay as they are',
    aliases: ['up'],
    run: (c) => runCommand(c, runUpdate),
  })

  cli.command('upgrade', {
    description: 'Move installed Packages to the Artifact published last',
    args: z.object({
      packages: z
        .array(z.string())
        .default([])
        .describe('Package names (default: every installed Package)'),
    }),
    options: z.object({
      force,
      yes: z
        .boolean()
        .optional()
        .describe('Do not ask before upgrading every Package; the other questions stay'),
    }),
    alias: { force: 'f', yes: 'y' },
    run: (c) =>
      runCommand(c, (runtime) =>
        runUpgrade(runtime, c.args.packages, {
          force: c.options.force ?? false,
          // Only a run that names no Packages asks: a name already says what to upgrade.
          ask: c.args.packages.length === 0 && c.options.yes !== true,
        }),
      ),
  })

  cli.command('uninstall', {
    description: 'Remove installed Packages: Apps move to the Trash, your data stays',
    aliases: ['rm', 'remove'],
    destructive: true,
    args: z.object({ packages: z.array(z.string()).min(1).describe('Package names') }),
    options: z.object({
      force: z
        .boolean()
        .optional()
        .describe('Quit running Apps without asking, ending one that stays open'),
    }),
    alias: { force: 'f' },
    run: (c) =>
      runCommand(c, async (runtime) => {
        const context = localContext(runtime)
        const packages: UninstallOutcome[] = []
        for (const name of c.args.packages) {
          packages.push(await uninstallPackage(context, name, { force: c.options.force ?? false }))
        }
        return { packages }
      }),
  })
}

/**
 * Runs `panda update`: updates Pandabrew and says how many installed Packages are outdated.
 *
 * @throws PandaError when Pandabrew could not be updated.
 */
async function runUpdate(runtime: Runtime) {
  const tokenLookup = await lookupToken(runtime)
  const self = await checkSelf(runtime, tokenLookup)
  if (self.status === 'failed') throw new PandaError(self.code, self.message, { hint: self.hint })
  if (self.status === 'current')
    runtime.reporter.success(`Pandabrew ${self.version} is already up to date`)
  return { self, ...(await reportOutdated(runtime, tokenLookup, self.status === 'updated')) }
}

/** Looks for a newer Pandabrew, installs it, and remembers when it looked. */
async function checkSelf(runtime: Runtime, tokenLookup: TokenLookup): Promise<SelfUpdateOutcome> {
  const self = await updateSelf(
    selfUpdateContext(runtime, tokenLookup.ok ? tokenLookup.token : undefined),
  )
  if (self.status === 'skipped') runtime.reporter.note(`Pandabrew skipped: ${self.reason}`)
  // After a failure the next `panda upgrade` has to look again.
  if (self.status === 'updated' || self.status === 'current')
    await recordUpdateCheck(runtime.paths.updateCheckFile)
  return self
}

/**
 * Updates Pandabrew before an upgrade, at most once in 24 hours, as `brew upgrade` does.
 *
 * @returns `undefined` when it did not look: the user turned it off, or the last check is recent.
 */
async function autoUpdate(
  runtime: Runtime,
  tokenLookup: TokenLookup,
): Promise<SelfUpdateOutcome | undefined> {
  if (isSelfUpdateDisabled(runtime.env)) return undefined
  if (await isUpdateCheckRecent(runtime.paths.updateCheckFile)) return undefined
  return checkSelf(runtime, tokenLookup)
}

/**
 * Tells how many installed Packages are outdated, without upgrading them.
 *
 * `panda update` has done its work by then, so a Registry that is missing or cannot be read does not fail it.
 *
 * @param justUpdated - Whether Pandabrew was replaced by a newer version in this run.
 * @returns The outdated Packages and those that could not be checked, or `undefined` without a readable Registry.
 */
async function reportOutdated(runtime: Runtime, tokenLookup: TokenLookup, justUpdated: boolean) {
  try {
    const registry = await openRegistry(runtime, tokenLookup)
    const report = await findOutdated({
      registry,
      receipts: runtime.receipts,
      host: runtime.host,
    })
    const { outdated } = report
    // This run is still the old version: the new one may be able to read the Manifest.
    const skipped = report.skipped.map(({ name, reason }) => ({
      name,
      reason: justUpdated
        ? reason.replace('Run `panda update`.', 'Run `panda outdated` to check it again.')
        : reason,
    }))
    for (const entry of skipped) runtime.reporter.warn(`${entry.name} skipped: ${entry.reason}`)
    if (outdated.length > 0) {
      const count = `${outdated.length} outdated ${outdated.length === 1 ? 'Package' : 'Packages'}`
      runtime.reporter.note(
        `You have ${count} installed. Upgrade with \`panda upgrade\` or list with \`panda outdated\`.`,
      )
    }
    return { outdated, skipped }
  } catch (error) {
    if (!(error instanceof PandaError)) throw error
    // Without a Registry there is nothing to check yet.
    if (error.code !== 'NO_REGISTRY')
      runtime.reporter.warn(`Installed Packages not checked: ${error.message}`)
    return undefined
  }
}

/** Runs `panda upgrade`, for the named Packages or for every installed one. */
async function runUpgrade(
  runtime: Runtime,
  names: string[],
  options: { force: boolean; ask: boolean },
) {
  const tokenLookup = await lookupToken(runtime)
  const self = await autoUpdate(runtime, tokenLookup)
  // Reported first: the Packages are upgraded all the same.
  if (self?.status === 'failed') warnSelfUpdateFailure(runtime, self)
  const updatedVersion = self?.status === 'updated' ? self.version : undefined
  // Left out of the result when Pandabrew did not look for a newer version of itself.
  const selfResult = self === undefined ? {} : { self }

  const progress: UpgradeOutcome = { upgraded: [], current: [], skipped: [], failed: [] }
  try {
    const registry = await openRegistry(runtime, tokenLookup)
    await upgradePackages(installContext(runtime, registry), names, { ...options, progress })
  } catch (error) {
    // Nothing has happened that the plain error would hide.
    const untouched =
      progress.upgraded.length + progress.failed.length + progress.skipped.length === 0
    if (names.length > 0 && updatedVersion === undefined && untouched) throw error
    const partial = suggestRerunOnManifestError(progress, updatedVersion)
    return { ...selfResult, ...reportStoppedUpgrade(runtime, error, partial, updatedVersion) }
  }

  const outcome = suggestRerunOnManifestError(progress, updatedVersion)
  reportUpgradeIssues(runtime, outcome)
  // A Package that could not be upgraded fails the command; the others are upgraded all the same.
  if (outcome.failed.length > 0) process.exitCode = 1
  // Only when every Package was checked and has the latest Artifact.
  else if (outcome.upgraded.length === 0 && outcome.skipped.length === 0)
    runtime.reporter.success('Installed Packages are up to date')
  return { ...selfResult, ...outcome }
}

/**
 * Reports an upgrade that stopped before every Package was handled, and sets the exit code.
 *
 * @returns The error beside what had been done until then.
 */
function reportStoppedUpgrade(
  runtime: Runtime,
  error: unknown,
  partial: UpgradeOutcome,
  updatedVersion: string | undefined,
) {
  const { code, message, hint } =
    error instanceof PandaError
      ? error
      : new PandaError('SYSTEM_ERROR', errorMessage(error), { cause: error })
  reportUpgradeIssues(runtime, partial)
  if (code === 'CANCELLED') {
    const cancelled = formatCancelMessage(updatedVersion, partial, message)
    runtime.reporter.warn(cancelled)
    process.exitCode = 130
    return { error: { code, message: cancelled, hint: undefined }, ...partial }
  }
  runtime.reporter.warn(`Packages not upgraded: ${message}${hint === undefined ? '' : ` ${hint}`}`)
  process.exitCode = 1
  return { error: { code, message, hint }, ...partial }
}

function formatCancelMessage(
  updatedVersion: string | undefined,
  partial: UpgradeOutcome,
  fallback: string,
): string {
  const upgradedCount = partial.upgraded.length
  if (updatedVersion !== undefined && upgradedCount > 0) {
    return `Cancelled: Pandabrew was updated to ${updatedVersion} and ${upgradedCount} Package(s) were upgraded; remaining Package upgrades stopped.`
  }
  if (updatedVersion !== undefined) {
    return `Cancelled: Pandabrew was updated to ${updatedVersion}; remaining Package upgrades stopped.`
  }
  if (upgradedCount > 0) {
    return `Cancelled: ${upgradedCount} Package(s) upgraded before stopping.`
  }
  return fallback
}

function warnSelfUpdateFailure(
  runtime: Runtime,
  self: Extract<SelfUpdateOutcome, { status: 'failed' }>,
): void {
  const hint = self.hint === undefined ? '' : ` ${self.hint}`
  runtime.reporter.warn(`Pandabrew not updated: ${self.message}${hint}`)
}

function reportUpgradeIssues(runtime: Runtime, outcome: UpgradeOutcome): void {
  for (const skipped of outcome.skipped)
    runtime.reporter.warn(`${skipped.name} skipped: ${skipped.reason}`)
  for (const failed of outcome.failed) {
    const hint = failed.hint === undefined ? '' : ` ${failed.hint}`
    runtime.reporter.warn(`${failed.name} not upgraded: ${failed.message}${hint}`)
  }
}

/** After Pandabrew updated itself, a Manifest the old version could not read needs only another run. */
function suggestRerunOnManifestError(
  outcome: UpgradeOutcome,
  updatedVersion: string | undefined,
): UpgradeOutcome {
  if (updatedVersion === undefined) return outcome
  const failed = outcome.failed.map((entry) =>
    entry.code === 'INVALID_MANIFEST' && entry.hint?.includes('panda update') === true
      ? {
          ...entry,
          hint: `Pandabrew was updated to ${updatedVersion}; run \`panda upgrade\` again to upgrade this Package.`,
        }
      : entry,
  )
  return { ...outcome, failed }
}

import { z } from 'incur'

import { PandaError, errorMessage } from '../core/errors.ts'
import { installPackage, uninstallPackage, upgradePackages } from '../features/install/install.ts'
import type {
  InstallOutcome,
  UninstallOutcome,
  UpgradeOutcome,
} from '../features/install/install.ts'
import { parsePackageSpec } from '../features/registry/manifest.ts'
import { updateSelf } from '../features/self-update/self-update.ts'
import type { SelfUpdateOutcome } from '../features/self-update/self-update.ts'
import {
  installContext,
  localContext,
  lookupToken,
  openRegistry,
  runCommand,
  selfUpdateContext,
} from './runtime.ts'
import type { PandaCli, Runtime } from './runtime.ts'

const force = z
  .boolean()
  .optional()
  .describe(
    'Do not ask: replace files Pandabrew did not install, quit running Apps (ending one that stays open), reinstall',
  )

/**
 * Adds `panda install`, `upgrade` and `uninstall`.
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

  cli.command('upgrade', {
    description: 'Update Pandabrew and move installed Packages to the Artifact published last',
    args: z.object({
      packages: z
        .array(z.string())
        .default([])
        .describe('Package names (default: Pandabrew and every installed Package)'),
    }),
    options: z.object({ force }),
    alias: { force: 'f' },
    run: (c) =>
      runCommand(c, async (runtime) => {
        const forceOption = { force: c.options.force ?? false }
        if (c.args.packages.length > 0) {
          const context = installContext(runtime, await openRegistry(runtime))
          const outcome = await upgradePackages(context, c.args.packages, forceOption)
          reportUpgradeIssues(runtime, outcome)
          // A Package that could not be upgraded fails the command; the others are upgraded all the same.
          if (outcome.failed.length > 0) process.exitCode = 1
          // Only when every named Package was checked and has the latest Artifact.
          else if (outcome.upgraded.length === 0 && outcome.skipped.length === 0)
            runtime.reporter.success('Everything is up to date')
          return outcome
        }

        return runBareUpgrade(runtime, forceOption)
      }),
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

async function runBareUpgrade(runtime: Runtime, forceOption: { force: boolean }) {
  const tokenLookup = await lookupToken(runtime)
  const self = await updateSelf(
    selfUpdateContext(runtime, tokenLookup.ok ? tokenLookup.token : undefined),
  )

  const progress: UpgradeOutcome = { upgraded: [], current: [], skipped: [], failed: [] }
  let rawOutcome: UpgradeOutcome
  try {
    const registry = await openRegistry(runtime, tokenLookup)
    rawOutcome = await upgradePackages(installContext(runtime, registry), [], {
      ...forceOption,
      progress,
    })
  } catch (error) {
    const pandaError =
      error instanceof PandaError
        ? error
        : new PandaError('SYSTEM_ERROR', errorMessage(error), { cause: error })
    const partial: UpgradeOutcome =
      self.status === 'updated'
        ? {
            ...progress,
            failed: suggestRerunOnManifestError(progress.failed, self.version),
          }
        : progress
    if (pandaError.code === 'CANCELLED') {
      warnSelfUpdateFailure(runtime, self)
      reportUpgradeIssues(runtime, partial)
      const message = formatCancelMessage(self, partial, pandaError.message)
      runtime.reporter.warn(message)
      process.exitCode = 130
      return {
        self,
        error: { code: 'CANCELLED' as const, message, hint: undefined },
        ...partial,
      }
    }
    warnSelfUpdateFailure(runtime, self)
    reportUpgradeIssues(runtime, partial)
    const hint = pandaError.hint === undefined ? '' : ` ${pandaError.hint}`
    runtime.reporter.warn(`Packages not upgraded: ${pandaError.message}${hint}`)
    process.exitCode = 1
    return {
      self,
      error: { code: pandaError.code, message: pandaError.message, hint: pandaError.hint },
      ...partial,
    }
  }

  const outcome: UpgradeOutcome =
    self.status === 'updated'
      ? {
          ...rawOutcome,
          failed: suggestRerunOnManifestError(rawOutcome.failed, self.version),
        }
      : rawOutcome
  reportBareUpgradeSummary(runtime, self, outcome)
  return { self, ...outcome }
}

function formatCancelMessage(
  self: SelfUpdateOutcome,
  partial: UpgradeOutcome,
  fallback: string,
): string {
  const upgradedCount = partial.upgraded.length
  if (self.status === 'updated' && upgradedCount > 0) {
    return `Cancelled: Pandabrew was updated to ${self.version} and ${upgradedCount} Package(s) were upgraded; remaining Package upgrades stopped.`
  }
  if (self.status === 'updated') {
    return `Cancelled: Pandabrew was updated to ${self.version}; remaining Package upgrades stopped.`
  }
  if (upgradedCount > 0) {
    return `Cancelled: ${upgradedCount} Package(s) upgraded before stopping.`
  }
  return fallback
}

function warnSelfUpdateFailure(runtime: Runtime, self: SelfUpdateOutcome): void {
  if (self.status !== 'failed') return
  const hint = self.hint === undefined ? '' : ` ${self.hint}`
  runtime.reporter.warn(`Pandabrew not updated: ${self.message}${hint}`)
}

function reportBareUpgradeSummary(
  runtime: Runtime,
  self: SelfUpdateOutcome,
  outcome: UpgradeOutcome,
): void {
  if (self.status === 'skipped') {
    runtime.reporter.note(`Pandabrew skipped: ${self.reason}`)
  }
  warnSelfUpdateFailure(runtime, self)
  reportUpgradeIssues(runtime, outcome)
  if (self.status === 'failed' || outcome.failed.length > 0) {
    process.exitCode = 1
    return
  }
  if (outcome.upgraded.length > 0 || outcome.skipped.length > 0) return
  if (self.status === 'skipped') {
    runtime.reporter.success('Installed Packages are up to date')
  } else if (self.status === 'current') {
    runtime.reporter.success('Everything is up to date')
  }
}

function reportUpgradeIssues(runtime: Runtime, outcome: UpgradeOutcome): void {
  for (const skipped of outcome.skipped)
    runtime.reporter.warn(`${skipped.name} skipped: ${skipped.reason}`)
  for (const failed of outcome.failed) {
    const hint = failed.hint === undefined ? '' : ` ${failed.hint}`
    runtime.reporter.warn(`${failed.name} not upgraded: ${failed.message}${hint}`)
  }
}

function suggestRerunOnManifestError(
  failed: UpgradeOutcome['failed'],
  updatedVersion: string,
): UpgradeOutcome['failed'] {
  return failed.map((entry) => {
    if (entry.code !== 'INVALID_MANIFEST' || entry.hint?.includes('panda --update') !== true) {
      return entry
    }
    return {
      ...entry,
      hint: `Pandabrew was updated to ${updatedVersion}; run \`panda upgrade\` again to upgrade this Package.`,
    }
  })
}

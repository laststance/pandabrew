import { z } from 'incur'

import { installPackage, uninstallPackage, upgradePackages } from '../features/install/install.ts'
import type { InstallOutcome, UninstallOutcome } from '../features/install/install.ts'
import { parsePackageSpec } from '../features/registry/manifest.ts'
import { installContext, localContext, openRegistry, runCommand } from './runtime.ts'
import type { PandaCli } from './runtime.ts'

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
    description: 'Move installed Packages to the Artifact published last',
    args: z.object({
      packages: z
        .array(z.string())
        .default([])
        .describe('Package names (default: every installed Package)'),
    }),
    options: z.object({ force }),
    alias: { force: 'f' },
    run: (c) =>
      runCommand(c, async (runtime) => {
        const context = installContext(runtime, await openRegistry(runtime))
        const outcome = await upgradePackages(context, c.args.packages, {
          force: c.options.force ?? false,
        })
        for (const skipped of outcome.skipped)
          runtime.reporter.warn(`${skipped.name} skipped: ${skipped.reason}`)
        for (const failed of outcome.failed) {
          const hint = failed.hint === undefined ? '' : ` ${failed.hint}`
          runtime.reporter.warn(`${failed.name} not upgraded: ${failed.message}${hint}`)
        }
        // A Package that could not be upgraded fails the command; the others are upgraded all the same.
        if (outcome.failed.length > 0) process.exitCode = 1
        // Only when every installed Package was checked and has the latest Artifact.
        else if (outcome.upgraded.length === 0 && outcome.skipped.length === 0)
          runtime.reporter.success('Everything is up to date')
        return outcome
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

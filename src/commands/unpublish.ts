import { z } from 'incur'

import { formatBytes } from '../core/reporter.ts'
import { unpublishPackage } from '../features/publish/unpublish.ts'
import type { UnpublishOutcome } from '../features/publish/unpublish.ts'
import { parsePackageSpec } from '../features/registry/manifest.ts'
import { openRegistry, print, runCommand } from './runtime.ts'
import type { PandaCli } from './runtime.ts'

/**
 * Adds `panda unpublish`.
 *
 * Called once by `createCli`. Removes a Package or one exact Artifact from the Registry
 * without touching what is installed on this Mac.
 *
 * @param cli - The root CLI.
 */
export function registerUnpublishCommand(cli: PandaCli): void {
  cli.command('unpublish', {
    description: 'Remove Packages or specific Artifacts from the Registry',
    destructive: true,
    args: z.object({
      packages: z
        .array(z.string())
        .min(1)
        .describe(
          'Package names (removes the whole Package), or package@artifact (such as tableminus@1.0.0_1) to remove one exact Artifact',
        ),
    }),
    options: z.object({
      dryRun: z
        .boolean()
        .optional()
        .describe('Show what would be unpublished without changing the Registry'),
      force: z
        .boolean()
        .optional()
        .describe('Do not ask before permanently deleting from the Registry'),
    }),
    alias: { force: 'f' },
    examples: [
      {
        args: { packages: ['tableminus'] },
        description: 'Remove the whole Package (Manifest and every Release)',
      },
      {
        args: { packages: ['tableminus@1.0.0'] },
        description: 'Remove only Artifact 1.0.0 (revision 0), leaving 1.0.0_1 intact',
      },
      {
        args: { packages: ['tableminus@1.0.0_1'] },
        description: 'Remove one exact Revision',
      },
    ],
    hint: 'Preview first with --dry-run. To remove an older Revision, copy its name from `panda info <package>` (for example `tableminus@1.0.0_1`). Local installs stay until `panda uninstall`.',
    run: (c) =>
      runCommand(c, async (runtime) => {
        // Syntax-validate every target before touching the Registry.
        const specs = c.args.packages.map(parsePackageSpec)
        const registry = await openRegistry(runtime)
        const packages: UnpublishOutcome[] = []
        // Process targets one by one so each may prompt independently.
        for (const spec of specs) {
          const outcome = await unpublishPackage(
            {
              registry,
              receipts: runtime.receipts,
              reporter: runtime.reporter,
              prompter: runtime.prompter,
            },
            spec,
            {
              dryRun: c.options.dryRun ?? false,
              force: c.options.force ?? false,
            },
          )
          if (outcome.status === 'dry-run') {
            const totalBytes = outcome.removed.reduce((sum, item) => sum + item.size, 0)
            print(runtime, [
              `Package    ${outcome.name}`,
              `Action     ${
                outcome.packageRemoved
                  ? 'Delete Package (Manifest and Releases)'
                  : `Remove ${outcome.removed.length} Artifact (keep ${outcome.remaining})`
              }`,
              `Artifacts  ${outcome.removed.map((item) => item.artifact).join(', ')}`,
              `Size       ${formatBytes(totalBytes)}`,
              `Registry   ${outcome.registry}`,
            ])
          }
          packages.push(outcome)
        }

        const seenUninstalls = new Set<string>()
        const uninstallCtas = packages
          .filter((entry) => {
            if (entry.status !== 'unpublished' || !entry.installedAffected) return false
            if (seenUninstalls.has(entry.name)) return false
            seenUninstalls.add(entry.name)
            return true
          })
          .map((entry) => ({
            command: `uninstall ${entry.name}`,
            description: 'remove it from this Mac too',
          }))
        if (uninstallCtas.length === 0) return { packages }
        return c.ok({ packages }, { cta: { commands: uninstallCtas } })
      }),
  })
}

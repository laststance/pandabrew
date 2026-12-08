import { z } from 'incur'

import { formatBytes } from '../core/reporter.ts'
import { publishPackage } from '../features/publish/publish.ts'
import { formatVersion } from '../features/registry/manifest.ts'
import { openRegistry, print, runCommand } from './runtime.ts'
import type { PandaCli } from './runtime.ts'

/**
 * Adds `panda publish`.
 *
 * Called once by `createCli`.
 *
 * @param cli - The root CLI.
 */
export function registerPublishCommand(cli: PandaCli): void {
  cli.command('publish', {
    description:
      'Publish locally built Apps and Bins to the Registry as a new Artifact of a Package',
    args: z.object({
      paths: z.array(z.string()).min(1).describe('Paths of .app bundles and executable files'),
    }),
    options: z.object({
      name: z.string().optional().describe('Package name (default: from the first App or Bin)'),
      version: z
        .string()
        .optional()
        .describe(
          'Version (default: from the App, else the latest Artifact; publishing it again raises the Revision)',
        ),
      description: z.string().optional().describe('One-line description of the Package'),
      dryRun: z.boolean().optional().describe('Show what would be published without uploading'),
      force: z
        .boolean()
        .optional()
        .describe('Do not ask when an App or Bin of the Package is left out'),
    }),
    alias: { name: 'n', description: 'd', force: 'f' },
    examples: [
      {
        args: { paths: ['release/mac-arm64/TableMinus.app'] },
        description: 'Publish an app; its Version comes from Info.plist',
      },
      {
        args: { paths: ['target/release/mytool'] },
        options: { version: '0.1.0' },
        description: 'First Publish of a Package without an App',
      },
    ],
    hint: 'An App and a Bin can be one Package: panda publish STRATA.app target/release/strata --name strata',
    run: (c) =>
      runCommand(c, async (runtime) => {
        const registry = await openRegistry(runtime)
        const outcome = await publishPackage(
          {
            paths: runtime.paths,
            registry,
            receipts: runtime.receipts,
            reporter: runtime.reporter,
            prompter: runtime.prompter,
            now: () => new Date(),
          },
          c.args.paths,
          {
            name: c.options.name,
            version: c.options.version,
            description: c.options.description,
            dryRun: c.options.dryRun ?? false,
            force: c.options.force ?? false,
          },
        )

        const shown = formatVersion(outcome.version, outcome.revision)
        // A dry run has nothing to celebrate: show the plan instead.
        if (outcome.status === 'dry-run') {
          print(runtime, [
            `Package   ${outcome.name}${outcome.newPackage ? ' (new)' : ''}`,
            `Version   ${shown}`,
            `Arch      ${outcome.arch}`,
            `Contents  ${[...outcome.apps, ...outcome.bins].join(', ')}`,
            `Size      ${formatBytes(outcome.bytes)} before compression`,
            `Registry  ${outcome.registry}`,
          ])
        }
        if (outcome.status !== 'published') return outcome
        return c.ok(outcome, {
          cta: {
            commands: [
              { command: `install ${outcome.name}`, description: 'on your other Macs' },
              { command: 'upgrade', description: 'on Macs that already have it' },
            ],
          },
        })
      }),
  })
}

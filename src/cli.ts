import { Binary, Cli } from 'incur'

import { registerDoctorCommand } from './commands/doctor.ts'
import { registerInspectCommands } from './commands/inspect.ts'
import { registerPackageCommands } from './commands/packages.ts'
import { registerPublishCommand } from './commands/publish.ts'
import { registerRegistryCommands } from './commands/registry.ts'
import type { PandaCli } from './commands/runtime.ts'
import { VERSION } from './core/version.ts'

/**
 * Builds the `panda` command line: the root CLI and every command.
 *
 * `src/bin.ts` calls this once and serves it. Results are returned as data and shown
 * to agents only (`outputPolicy`); for a person each command prints its own summary.
 *
 * @returns The CLI, ready for `serve()`.
 *
 * @example
 * ```ts
 * await createCli().serve()
 * ```
 */
export function createCli(): PandaCli {
  const cli = Cli.create('panda', {
    aliases: ['pandabrew'],
    description:
      'Install the apps and tools you build yourself, from your own private GitHub repository.',
    version: VERSION,
    outputPolicy: 'agent-only',
    // A standalone binary updates itself from GitHub Releases; an npm install is updated by its package manager.
    update: Binary.github({ repository: 'laststance/pandabrew' }),
    sync: {
      suggestions: [
        'Publish the app I just built with panda',
        'Install rnote with panda',
        'Which of my panda packages are outdated?',
      ],
    },
  })

  registerRegistryCommands(cli)
  registerPublishCommand(cli)
  registerPackageCommands(cli)
  registerInspectCommands(cli)
  registerDoctorCommand(cli)
  return cli
}

import { Binary, Cli } from 'incur'

import { registerDoctorCommand } from './commands/doctor.ts'
import { registerInspectCommands } from './commands/inspect.ts'
import { registerPackageCommands } from './commands/packages.ts'
import { registerPublishCommand } from './commands/publish.ts'
import { registerRegistryCommands } from './commands/registry.ts'
import type { PandaCli } from './commands/runtime.ts'
import { registerUnpublishCommand } from './commands/unpublish.ts'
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
    // The npm package is `pandabrew`, not `panda`. Without this, the commands incur writes for
    // agents (`panda mcp add`, the hint to update skills) would run `npx panda`: someone else's package.
    package: 'pandabrew',
    // A standalone binary is not an npm package at all: agents start this very file.
    ...(Binary.target === undefined ? {} : { mcp: { command: standaloneMcpCommand() } }),
    outputPolicy: 'agent-only',
    // A standalone binary updates itself from GitHub Releases; an npm install is updated by its package manager.
    update: Binary.github({ repository: 'laststance/pandabrew' }),
    sync: {
      suggestions: [
        'Publish the app I just built with panda',
        'Install tableminus with panda',
        'Which of my panda packages are outdated?',
      ],
    },
  })

  registerRegistryCommands(cli)
  registerPublishCommand(cli)
  registerUnpublishCommand(cli)
  registerPackageCommands(cli)
  registerInspectCommands(cli)
  registerDoctorCommand(cli)
  return cli
}

/**
 * Builds the command an agent runs to start the standalone binary as an MCP server.
 *
 * The command passes through `add-mcp`, which reads no quotes: it splits on spaces, and
 * takes a string that starts with `/` as one command without arguments. So the path is
 * neither quoted nor first: `env` starts it. A path that holds a space cannot be written
 * that way; then the bare `panda` is registered, which install.sh puts on `PATH`.
 *
 * @returns Such as `env /Users/you/.local/bin/panda --mcp`.
 */
function standaloneMcpCommand(): string {
  return process.execPath.includes(' ') ? 'panda --mcp' : `env ${process.execPath} --mcp`
}

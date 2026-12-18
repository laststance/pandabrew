import { Binary, Cli } from 'incur'

import { registerDoctorCommand } from './commands/doctor.ts'
import { registerInspectCommands } from './commands/inspect.ts'
import { registerPackageCommands } from './commands/packages.ts'
import { registerPublishCommand } from './commands/publish.ts'
import { registerRegistryCommands } from './commands/registry.ts'
import type { PandaCli } from './commands/runtime.ts'
import { registerUnpublishCommand } from './commands/unpublish.ts'
import { VERSION } from './core/version.ts'

const BUILTIN_STOP_FLAGS = new Set([
  '-h',
  '--help',
  '--update',
  '--incur-update-check',
  '--version',
  '--schema',
  '--llms',
  '--llms-full',
  '--mcp',
])

const VALUE_FLAGS = new Set(['--format', '--filter-output', '--token-limit', '--token-offset'])

const BOOLEAN_FLAGS = new Set([
  '-f',
  '--force',
  '--no-force',
  '--json',
  '--full-output',
  '--token-count',
])

type ArgvTokenKind = 'stop' | 'value' | 'boolean' | 'positional'

function isKnownInlineFlag(token: string): boolean {
  const eq = token.indexOf('=')
  if (eq === -1) return false
  const name = token.slice(0, eq)
  return VALUE_FLAGS.has(name) || BOOLEAN_FLAGS.has(name)
}

function classifyUpgradeToken(token: string): ArgvTokenKind {
  if (BUILTIN_STOP_FLAGS.has(token)) return 'stop'
  if (VALUE_FLAGS.has(token)) return 'value'
  if (BOOLEAN_FLAGS.has(token) || isKnownInlineFlag(token)) return 'boolean'
  return token.startsWith('-') ? 'stop' : 'positional'
}

/**
 * Detects whether raw CLI arguments invoke `panda upgrade` with no Package names.
 *
 * Used by `createCli` to pass `update: false` to `incur` only for bare `panda upgrade` runs,
 * preventing `incur` from printing a stale `panda --update` CTA after `panda upgrade` itself
 * already checked or updated Pandabrew.
 *
 * @param argv - Command-line arguments after the executable and script path.
 * @returns `true` only when the command will run bare `panda upgrade` (no Package arguments and no stop flags).
 *
 * @example
 * ```ts
 * isBareUpgradeInvocation(['upgrade', '-f']) // true
 * isBareUpgradeInvocation(['upgrade', 'tableminus']) // false
 * ```
 */
export function isBareUpgradeInvocation(argv: string[]): boolean {
  const positionals: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === undefined) continue
    if (token === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    const kind = classifyUpgradeToken(token)
    if (kind === 'stop') return false
    if (kind === 'value') {
      if (argv[i + 1] === undefined) return false
      i++
    } else if (kind === 'positional') {
      positionals.push(token)
    }
  }
  return positionals.length === 1 && positionals[0] === 'upgrade'
}

/**
 * Builds the `panda` command line: the root CLI and every command.
 *
 * `src/bin.ts` calls this once and serves it. Results are returned as data and shown
 * to agents only (`outputPolicy`); for a person each command prints its own summary.
 *
 * @param argv - Raw arguments used to suppress incur's stale update banner on bare `panda upgrade`.
 * @returns The CLI, ready for `serve()`.
 *
 * @example
 * ```ts
 * await createCli().serve()
 * ```
 */
export function createCli(argv: string[] = process.argv.slice(2)): PandaCli {
  const update = isBareUpgradeInvocation(argv)
    ? false
    : Binary.github({ repository: 'laststance/pandabrew' })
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
    update,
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

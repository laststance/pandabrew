import { spawn } from 'node:child_process'
import path from 'node:path'

import type { World } from './world.ts'

/** What one run of the `panda` command line left behind. */
export type CliResult = {
  code: number
  stdout: string
  stderr: string
  /** Standard output parsed as JSON; use with `--json`. */
  json(): unknown
}

/** The repository root, where `src/bin.ts` lives. */
const ROOT = path.resolve(import.meta.dirname, '..', '..')

/**
 * The command line under test.
 *
 * By default the TypeScript entry runs on Node. `PANDA_BIN` points the same tests at a
 * build instead: the npm bundle (`dist/bin.mjs`) or the standalone binary
 * (`dist-bin/panda-darwin-arm64`), which runs on Bun's runtime.
 */
export function pandaCommand(): { kind: 'binary' | 'node'; file: string; args: string[] } {
  const bin = process.env.PANDA_BIN
  if (bin === undefined || bin === '')
    return { kind: 'node', file: process.execPath, args: [path.join(ROOT, 'src', 'bin.ts')] }
  const resolved = path.resolve(ROOT, bin)
  return /\.[cm]?js$/.test(resolved)
    ? { kind: 'node', file: process.execPath, args: [resolved] }
    : { kind: 'binary', file: resolved, args: [] }
}

/**
 * Runs `panda` as a separate process inside a test world.
 *
 * The process sees the world's fake GitHub and temporary folders through environment
 * variables, exactly as a user would configure them. Its output is not a terminal, so
 * it behaves as it does for an agent or a script.
 *
 * @param world - The world to run in.
 * @param args - Command-line arguments.
 * @param options - `cwd` is the working folder; `env` adds or overrides variables; `tty` runs it inside a pseudo terminal; `command` overrides the executable for self-update tests.
 * @returns Exit code and output.
 */
export function panda(
  world: World,
  args: string[],
  options: {
    cwd?: string
    env?: Record<string, string>
    tty?: boolean
    command?: { file: string; args?: string[] }
  } = {},
): Promise<CliResult> {
  const base = options.command ?? pandaCommand()
  const argv = [...(base.args ?? []), ...args]
  // `script` gives the process a terminal, which is how a person runs it.
  const [spawnFile, spawnArgs] = options.tty
    ? ['/usr/bin/script', ['-q', '/dev/null', base.file, ...argv]]
    : [base.file, argv]
  return new Promise((resolve, reject) => {
    const child = spawn(spawnFile, spawnArgs, {
      cwd: options.cwd ?? world.buildDir,
      env: {
        PATH: `${world.paths.binDir}:/usr/bin:/bin`,
        HOME: path.dirname(world.paths.home),
        NO_COLOR: '1',
        NO_UPDATE_NOTIFIER: '1',
        PANDABREW_NO_SELF_UPDATE: '1',
        ...world.env,
        ...options.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    child.on('error', reject)
    child.on('close', (code) =>
      resolve({
        code: code ?? -1,
        stdout,
        stderr,
        json: () => JSON.parse(stdout) as unknown,
      }),
    )
  })
}

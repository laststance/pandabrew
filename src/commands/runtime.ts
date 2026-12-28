import { execFileSync } from 'node:child_process'
import { Binary } from 'incur'
import type { Cli } from 'incur'

import { readConfig, requireRegistry } from '../core/config.ts'
import { PandaError } from '../core/errors.ts'
import { resolvePaths } from '../core/paths.ts'
import type { PandaPaths } from '../core/paths.ts'
import { createTerminalPrompter } from '../core/prompter.ts'
import type { Prompter } from '../core/prompter.ts'
import { createHumanReporter, silentReporter } from '../core/reporter.ts'
import type { Reporter } from '../core/reporter.ts'
import { VERSION } from '../core/version.ts'
import type { InstallContext } from '../features/install/install.ts'
import { ReceiptStore } from '../features/install/receipts.ts'
import { createMacSystem } from '../features/install/system.ts'
import { GitHubClient } from '../features/registry/github.ts'
import type { HostArch } from '../features/registry/manifest.ts'
import { Registry } from '../features/registry/registry.ts'
import { findToken } from '../features/registry/token.ts'
import { detectInstallation } from '../features/self-update/self-update.ts'
import type { SelfUpdateContext } from '../features/self-update/self-update.ts'

/** The root CLI that every `register…` function adds its commands to. */
export type PandaCli = Cli.Cli

/** Result of looking up a GitHub token once so `panda upgrade` never runs `gh auth token` twice. */
export type TokenLookup = { ok: true; token: string } | { ok: false; error: PandaError }

const PUBLIC_GITHUB_API_ORIGIN = 'https://api.github.com'

/** The part of incur's command context that the shared helpers use. */
type CommandContext = {
  /** Standard output is not a terminal: an agent or a pipe reads it. */
  agent: boolean
  /** `--json` or `--format` was given. */
  formatExplicit: boolean
  /** Ends the command with an error result. */
  error: (options: {
    code: string
    message: string
    hint?: string | undefined
    exitCode?: number | undefined
  }) => never
}

/** What every command needs to know about where and for whom it runs. */
export type Runtime = {
  env: Record<string, string | undefined>
  paths: PandaPaths
  /** A person reads the terminal and asked for no machine format. */
  human: boolean
  /** Progress for a person, silence for an agent. */
  reporter: Reporter
  /** Present only when someone can answer a question. */
  prompter: Prompter | undefined
  /** This Mac's architecture. */
  host: HostArch
  receipts: ReceiptStore
}

/**
 * Runs the body of a command and turns a `PandaError` into incur's error result.
 *
 * Every command goes through this, so each failure reaches the user as one line with
 * a code and a hint, in the terminal and in `--json` alike. Other errors are bugs and
 * are left for incur to report.
 *
 * @param c - incur's command context.
 * @param action - The command body; it receives the {@link Runtime}.
 * @returns Whatever the body returns.
 */
export async function runCommand<T>(
  c: CommandContext,
  action: (runtime: Runtime) => Promise<T>,
): Promise<T> {
  try {
    return await action(createRuntime(c))
  } catch (error) {
    if (!(error instanceof PandaError)) throw error
    return c.error({
      code: error.code,
      message: error.message,
      hint: error.hint,
      // 130 is what a shell reports for a command stopped with Ctrl-C.
      exitCode: error.code === 'CANCELLED' ? 130 : 1,
    })
  }
}

/**
 * Builds the {@link Runtime} of one command run.
 *
 * @param c - Tells whether a person or an agent is on the other end.
 * @returns The runtime.
 * @throws PandaError `UNSUPPORTED_PLATFORM` anywhere but macOS.
 */
function createRuntime(c: Pick<CommandContext, 'agent' | 'formatExplicit'>): Runtime {
  if (process.platform !== 'darwin') {
    throw new PandaError('UNSUPPORTED_PLATFORM', 'Pandabrew runs on macOS only.')
  }
  const human = !c.agent && !c.formatExplicit
  const paths = resolvePaths(process.env)
  return {
    env: process.env,
    paths,
    human,
    reporter: human ? createHumanReporter() : silentReporter,
    prompter: human && process.stdin.isTTY ? createTerminalPrompter() : undefined,
    host: hostArch(),
    receipts: new ReceiptStore(paths.receiptsDir),
  }
}

/**
 * Finds this Mac's architecture.
 *
 * `process.arch` is not enough: under Rosetta (a terminal opened with Rosetta, an Intel
 * build of Node.js carried over from an older Mac) it says `x64` on Apple silicon, and every
 * Artifact built for `arm64` would be refused. So an `x64` process asks the hardware.
 */
function hostArch(): HostArch {
  if (process.arch === 'arm64') return 'arm64'
  try {
    const answer = execFileSync('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return answer.trim() === '1' ? 'arm64' : 'x64'
  } catch {
    // An Intel Mac does not know the key.
    return 'x64'
  }
}

function parseIdleTimeoutMs(env: Record<string, string | undefined>): number | undefined {
  const raw = Number(env.PANDABREW_IDLE_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : undefined
}

function connectGitHubWithToken(runtime: Runtime, token: string): GitHubClient {
  return new GitHubClient({
    token,
    apiUrl: runtime.env.PANDABREW_GITHUB_API_URL,
    uploadsUrl: runtime.env.PANDABREW_GITHUB_UPLOADS_URL,
    userAgent: `pandabrew/${VERSION}`,
    idleTimeoutMs: parseIdleTimeoutMs(runtime.env),
  })
}

/**
 * Creates the GitHub client with the user's token.
 *
 * @param runtime - Read for the token and, in tests, other GitHub addresses.
 * @returns The client.
 * @throws PandaError `NO_TOKEN` when no token can be found.
 */
export async function connectGitHub(runtime: Runtime): Promise<GitHubClient> {
  const { token } = await findToken(runtime.env)
  return connectGitHubWithToken(runtime, token)
}

/**
 * Returns the GitHub token only when the configured Registry targets public GitHub.
 *
 * Prevents a GitHub Enterprise Server or local test-server token from being sent to
 * `https://api.github.com` during Pandabrew self-updates.
 *
 * @param token - Optional token resolved for the Registry.
 * @param registryApiUrl - Value of `PANDABREW_GITHUB_API_URL`, if set.
 * @param ghHost - Value of `GH_HOST`, if set.
 * @returns The token when targeting public GitHub (`github.com` / `https://api.github.com`), otherwise `undefined`.
 */
export function tokenForPublicGitHub(
  token: string | undefined,
  registryApiUrl: string | undefined,
  ghHost?: string,
): string | undefined {
  if (token === undefined || token === '') return undefined
  const trimmedHost = ghHost?.trim()
  if (
    trimmedHost !== undefined &&
    trimmedHost !== '' &&
    trimmedHost.toLowerCase() !== 'github.com'
  ) {
    return undefined
  }
  const trimmed = registryApiUrl?.trim()
  if (trimmed === undefined || trimmed === '') return token
  try {
    return new URL(trimmed).origin === PUBLIC_GITHUB_API_ORIGIN ? token : undefined
  } catch {
    return undefined
  }
}

/**
 * Looks up a GitHub token without throwing when none is configured.
 *
 * Used by `panda update` and `panda upgrade` so Pandabrew self-updates can run before a Registry or token
 * is configured, while still letting `openRegistry` reuse either the resolved token or the
 * `NO_TOKEN` failure so `gh auth token` runs at most once per command.
 *
 * @param runtime - Read for the token environment variables.
 * @returns `{ ok: true, token }` when found, or `{ ok: false, error }` on `NO_TOKEN`.
 */
export async function lookupToken(runtime: Runtime): Promise<TokenLookup> {
  try {
    return { ok: true, token: (await findToken(runtime.env)).token }
  } catch (error) {
    if (error instanceof PandaError && error.code === 'NO_TOKEN') return { ok: false, error }
    throw error
  }
}

/**
 * Opens the Registry registered on this Mac.
 *
 * @param runtime - Read for the settings and the token.
 * @param tokenLookup - Token lookup already performed earlier in this command, avoiding duplicate `gh auth token` calls.
 * @returns The Registry.
 * @throws PandaError `NO_REGISTRY` when none is registered, `NO_TOKEN` when no token can be found.
 */
export async function openRegistry(runtime: Runtime, tokenLookup?: TokenLookup): Promise<Registry> {
  const repo = requireRegistry(await readConfig(runtime.paths))
  let token: string
  if (tokenLookup === undefined) {
    token = (await findToken(runtime.env)).token
  } else if (tokenLookup.ok) {
    token = tokenLookup.token
  } else {
    throw tokenLookup.error
  }
  return new Registry(repo, connectGitHubWithToken(runtime, token))
}

/**
 * Builds the context `updateSelf` uses to check for and install a newer Pandabrew.
 *
 * Reads `incur`'s embedded `Binary.target` at the CLI boundary so the self-update feature
 * module stays free of `incur` imports (ADR 0002).
 *
 * @param runtime - The command's runtime, providing env overrides and the Reporter.
 * @param token - Optional GitHub token reused from the Registry session.
 * @returns Context ready to pass to `updateSelf`.
 */
export function selfUpdateContext(runtime: Runtime, token: string | undefined): SelfUpdateContext {
  return {
    currentVersion: VERSION,
    install: detectInstallation({
      binaryTarget: Binary.target,
      execPath: process.execPath,
      entryPath: process.argv[1],
      packagesDir: runtime.paths.packagesDir,
      env: runtime.env,
    }),
    reporter: runtime.reporter,
    releaseApiUrl: runtime.env.PANDABREW_SELF_UPDATE_API_URL,
    githubToken: tokenForPublicGitHub(
      token,
      runtime.env.PANDABREW_GITHUB_API_URL,
      runtime.env.GH_HOST,
    ),
    npmRegistryUrl: runtime.env.PANDABREW_NPM_REGISTRY_URL,
    idleTimeoutMs: parseIdleTimeoutMs(runtime.env),
    env: runtime.env,
  }
}

/**
 * Builds what an operation on this Mac alone needs: no Registry, no token.
 *
 * `panda uninstall` uses it directly, so it works offline.
 *
 * @param runtime - The command's runtime.
 * @returns Paths, Receipts, the real macOS, reporting and prompting.
 */
export function localContext(
  runtime: Runtime,
): Pick<InstallContext, 'paths' | 'receipts' | 'system' | 'reporter' | 'prompter'> {
  return {
    paths: runtime.paths,
    receipts: runtime.receipts,
    system: createMacSystem(runtime.paths),
    reporter: runtime.reporter,
    prompter: runtime.prompter,
  }
}

/**
 * Builds the context of install and upgrade from the runtime.
 *
 * @param runtime - The command's runtime.
 * @param registry - The opened Registry.
 * @returns The context, wired to the real macOS.
 */
export function installContext(runtime: Runtime, registry: Registry): InstallContext {
  return {
    ...localContext(runtime),
    registry,
    host: runtime.host,
    env: runtime.env,
    now: () => new Date(),
  }
}

/**
 * Prints lines for a person; says nothing to an agent, which gets the structured result instead.
 *
 * Used by the commands whose answer is the output itself (`list`, `search`, `info`, …),
 * so it goes to standard output.
 *
 * @param runtime - Decides whether anything is printed.
 * @param lines - The lines to print.
 */
export function print(runtime: Runtime, lines: string[]): void {
  if (runtime.human && lines.length > 0) process.stdout.write(`${lines.join('\n')}\n`)
}

/**
 * Lays rows out in columns of equal width.
 *
 * @param rows - Cells per row; every row has the same number of cells.
 * @returns One line per row, cells separated by two spaces, trailing spaces removed.
 *
 * @example
 * ```ts
 * table([['rnote', '1.0.0'], ['key', '1.0.0_2']]) // ['rnote  1.0.0', 'key    1.0.0_2']
 * ```
 */
export function table(rows: string[][]): string[] {
  const widths: number[] = []
  for (const row of rows) {
    row.forEach((cell, column) => (widths[column] = Math.max(widths[column] ?? 0, cell.length)))
  }
  return rows.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join('  ')
      .trimEnd(),
  )
}

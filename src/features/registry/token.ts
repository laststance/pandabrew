import { PandaError } from '../../core/errors.ts'
import { exec } from '../../core/exec.ts'

/** Where a GitHub token was found. Shown by `panda doctor`. */
export type TokenSource = 'PANDABREW_GITHUB_TOKEN' | 'GH_TOKEN' | 'GITHUB_TOKEN' | 'gh auth token'

/** A GitHub token and the place it came from. */
export type FoundToken = {
  token: string
  source: TokenSource
}

const PUBLIC_GITHUB_API_ORIGIN = 'https://api.github.com'

/**
 * Decides whether `gh auth token` should pin `--hostname github.com`.
 *
 * `GitHubClient` talks to `PANDABREW_GITHUB_API_URL` (defaulting to `https://api.github.com`)
 * and ignores `GH_HOST`, so pinning `github.com` depends strictly on `PANDABREW_GITHUB_API_URL`.
 *
 * @param env - Environment variables to inspect.
 * @returns `true` when `PANDABREW_GITHUB_API_URL` is unset/empty or targets `https://api.github.com`.
 */
export function shouldPinPublicGitHubHost(env: Record<string, string | undefined>): boolean {
  const apiUrl = env.PANDABREW_GITHUB_API_URL?.trim()
  if (apiUrl === undefined || apiUrl === '') return true
  try {
    return new URL(apiUrl).origin === PUBLIC_GITHUB_API_ORIGIN
  } catch {
    return false
  }
}

/**
 * Asks the GitHub CLI for the token of its active account.
 *
 * Pins `--hostname github.com` when targeting public GitHub so a GHES default host in `gh`
 * cannot leak a corporate token into public GitHub API requests.
 *
 * @param env - Environment variables used to decide whether to pin `github.com`.
 * @returns The token, or `undefined` when `gh` is missing or not logged in.
 */
async function ghAuthToken(env: Record<string, string | undefined>): Promise<string | undefined> {
  const args = shouldPinPublicGitHubHost(env)
    ? ['auth', 'token', '--hostname', 'github.com']
    : ['auth', 'token']
  const result = await exec('gh', args, { timeoutMs: 10_000 })
  const token = result.stdout.trim()
  return result.code === 0 && token !== '' ? token : undefined
}

/**
 * Finds the GitHub token Pandabrew uses to reach the Registry.
 *
 * Pandabrew has no login of its own. It looks, in this order, at `PANDABREW_GITHUB_TOKEN`,
 * `GH_TOKEN`, `GITHUB_TOKEN`, and then asks the GitHub CLI. Every command that talks
 * to the Registry calls this once.
 *
 * @param env - The environment to read the variables from.
 * @param askGh - Looks up the GitHub CLI's token; replaced in tests.
 * @returns The first token found and where it came from.
 * @throws PandaError `NO_TOKEN` when none of the four places has a token.
 *
 * @example
 * ```ts
 * const { token, source } = await findToken(process.env)
 * ```
 */
export async function findToken(
  env: Record<string, string | undefined>,
  askGh: () => Promise<string | undefined> = () => ghAuthToken(env),
): Promise<FoundToken> {
  const variables = ['PANDABREW_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'] as const
  for (const source of variables) {
    const token = env[source]?.trim()
    if (token) return { token, source }
  }

  const token = await askGh()
  if (token !== undefined) return { token, source: 'gh auth token' }

  throw new PandaError('NO_TOKEN', 'No GitHub token found.', {
    hint: 'Run `gh auth login`, or set PANDABREW_GITHUB_TOKEN to a token that can read the Registry.',
  })
}

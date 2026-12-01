import { access, constants } from 'node:fs/promises'

import { readConfig } from '../core/config.ts'
import { PandaError } from '../core/errors.ts'
import { pathExists } from '../core/fs.ts'
import { GitHubClient } from '../features/registry/github.ts'
import { findToken } from '../features/registry/token.ts'
import { print, runCommand } from './runtime.ts'
import type { PandaCli, Runtime } from './runtime.ts'

/** The result of one check of `panda doctor`. */
type Check = {
  name: string
  /** `warn` works but deserves a look; `fail` stops Pandabrew from working. */
  status: 'ok' | 'warn' | 'fail'
  detail: string
}

/**
 * Adds `panda doctor`.
 *
 * Called once by `createCli`.
 *
 * @param cli - The root CLI.
 */
export function registerDoctorCommand(cli: PandaCli): void {
  cli.command('doctor', {
    description:
      'Check that Pandabrew can reach GitHub, the Registry and the folders it installs to',
    run: (c) =>
      runCommand(c, async (runtime) => {
        const checks = await diagnose(runtime)
        const mark = { ok: '✓', warn: '!', fail: '✗' }
        print(
          runtime,
          checks.map((check) => `${mark[check.status]} ${check.name}: ${check.detail}`),
        )
        return { ok: checks.every((check) => check.status !== 'fail'), checks }
      }),
  })
}

/**
 * Runs every check, in the order a first-time setup would hit the problems.
 *
 * A failed check never throws: the point of `doctor` is to show all of them at once.
 */
async function diagnose(runtime: Runtime): Promise<Check[]> {
  const checks: Check[] = []
  const { paths } = runtime

  // GitHub token: without one, nothing else about GitHub can be checked.
  let github: GitHubClient | undefined
  try {
    const { token, source } = await findToken(runtime.env)
    github = new GitHubClient({
      token,
      apiUrl: runtime.env.PANDABREW_GITHUB_API_URL,
      uploadsUrl: runtime.env.PANDABREW_GITHUB_UPLOADS_URL,
    })
    const { login } = await github.getUser()
    checks.push({ name: 'GitHub token', status: 'ok', detail: `${login}, from ${source}` })
  } catch (error) {
    github = undefined
    checks.push({ name: 'GitHub token', status: 'fail', detail: explain(error) })
  }

  const { registry } = await readConfig(paths)
  if (registry === undefined) {
    checks.push({
      name: 'Registry',
      status: 'fail',
      detail: 'none registered; run `panda registry set <owner/repo>`',
    })
  } else if (github !== undefined) {
    try {
      const repo = await github.getRepo(registry)
      if (repo === undefined) {
        checks.push({
          name: 'Registry',
          status: 'fail',
          detail: `${registry} does not exist, or the token cannot see it`,
        })
      } else {
        const access = repo.canPush ? 'read and publish' : 'read only'
        checks.push({
          name: 'Registry',
          status: repo.private ? 'ok' : 'warn',
          detail: `${repo.fullName}, ${repo.private ? 'private' : 'public: anyone can download its Artifacts'}, ${access}`,
        })
      }
    } catch (error) {
      checks.push({ name: 'Registry', status: 'fail', detail: explain(error) })
    }
  } else {
    checks.push({
      name: 'Registry',
      status: 'warn',
      detail: `${registry}, not checked without a token`,
    })
  }

  const appDirWritable = await access(paths.appDir, constants.W_OK).then(
    () => true,
    () => false,
  )
  checks.push(
    appDirWritable
      ? { name: 'App folder', status: 'ok', detail: paths.appDir }
      : {
          name: 'App folder',
          status: 'fail',
          detail: `${paths.appDir} is not writable; set PANDABREW_APP_DIR`,
        },
  )

  const onPath = (runtime.env.PATH ?? '').split(':').includes(paths.binDir)
  checks.push(
    onPath
      ? { name: 'Bin folder', status: 'ok', detail: `${paths.binDir}, on PATH` }
      : {
          name: 'Bin folder',
          status: 'warn',
          detail: `${paths.binDir} is not on PATH; installed Bins will not be found`,
        },
  )

  // Receipts whose App was removed by hand.
  const receipts = await runtime.receipts.list()
  const gone: string[] = []
  for (const receipt of receipts) {
    for (const app of receipt.apps) if (!(await pathExists(app.path))) gone.push(app.path)
  }
  checks.push(
    gone.length === 0
      ? {
          name: 'Installed Packages',
          status: 'ok',
          detail: `${receipts.length} installed, all in place`,
        }
      : {
          name: 'Installed Packages',
          status: 'warn',
          detail: `missing: ${gone.join(', ')}; reinstall with \`panda install\``,
        },
  )
  return checks
}

/** Turns a failure into one line for the check list. */
function explain(error: unknown): string {
  if (error instanceof PandaError)
    return error.hint === undefined ? error.message : `${error.message} ${error.hint}`
  return String(error)
}

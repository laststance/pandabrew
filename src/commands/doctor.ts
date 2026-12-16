import { access, constants, readdir, rm } from 'node:fs/promises'
import path from 'node:path'

import { readConfig } from '../core/config.ts'
import { PandaError } from '../core/errors.ts'
import { isLinkTo, pathExists } from '../core/fs.ts'
import { VERSION } from '../core/version.ts'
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
        const ok = checks.every((check) => check.status !== 'fail')
        // A failed check fails the command, so a script can rely on the exit code; the checks stay in the output.
        if (!ok) process.exitCode = 1
        return { ok, checks }
      }),
  })
}

/**
 * Runs every check, in the order a first-time setup would hit the problems.
 *
 * A failed check never throws: the point of `doctor` is to show all of them at once.
 */
async function diagnose(runtime: Runtime): Promise<Check[]> {
  const { check: token, github } = await checkToken(runtime)
  return [
    token,
    await checkRegistry(runtime, github),
    await checkAppFolder(runtime),
    checkBinFolder(runtime),
    await checkReceipts(runtime),
    await checkReplaced(runtime),
  ]
}

/** Finds the GitHub token and asks GitHub whose it is; without one, the Registry cannot be checked. */
async function checkToken(
  runtime: Runtime,
): Promise<{ check: Check; github: GitHubClient | undefined }> {
  try {
    const { token, source } = await findToken(runtime.env)
    const github = new GitHubClient({
      token,
      apiUrl: runtime.env.PANDABREW_GITHUB_API_URL,
      uploadsUrl: runtime.env.PANDABREW_GITHUB_UPLOADS_URL,
      userAgent: `pandabrew/${VERSION}`,
    })
    const { login } = await github.getUser()
    return {
      check: { name: 'GitHub token', status: 'ok', detail: `${login}, from ${source}` },
      github,
    }
  } catch (error) {
    return {
      check: { name: 'GitHub token', status: 'fail', detail: explain(error) },
      github: undefined,
    }
  }
}

/** Checks that a Registry is registered, exists, and says how it may be used. */
async function checkRegistry(runtime: Runtime, github: GitHubClient | undefined): Promise<Check> {
  const name = 'Registry'
  const { registry } = await readConfig(runtime.paths)
  if (registry === undefined) {
    return {
      name,
      status: 'fail',
      detail: 'none registered; run `panda registry set <owner/repo>`',
    }
  }
  if (github === undefined)
    return { name, status: 'warn', detail: `${registry}, not checked without a token` }
  try {
    const repo = await github.getRepo(registry)
    if (repo === undefined) {
      return {
        name,
        status: 'fail',
        detail: `${registry} does not exist, or the token cannot see it`,
      }
    }
    const visibility = repo.private ? 'private' : 'public: anyone can download its Artifacts'
    const access = repo.canPush ? 'read and publish' : 'read only'
    return {
      name,
      status: repo.private ? 'ok' : 'warn',
      detail: `${repo.fullName}, ${visibility}, ${access}`,
    }
  } catch (error) {
    return { name, status: 'fail', detail: explain(error) }
  }
}

/** Checks that Apps can be written to the folder they are installed to. */
async function checkAppFolder(runtime: Runtime): Promise<Check> {
  const { appDir } = runtime.paths
  // A folder that is not there yet is made by the first Install: what counts then is
  // whether the nearest folder above it that exists can be written.
  let nearest = appDir
  while (!(await pathExists(nearest)) && path.dirname(nearest) !== nearest) {
    nearest = path.dirname(nearest)
  }
  const writable = await access(nearest, constants.W_OK).then(
    () => true,
    () => false,
  )
  return writable
    ? { name: 'App folder', status: 'ok', detail: appDir }
    : {
        name: 'App folder',
        status: 'fail',
        detail: `${appDir} is not writable; set PANDABREW_APP_DIR`,
      }
}

/** Checks that the folder Bins are linked into is on `PATH`. */
function checkBinFolder(runtime: Runtime): Check {
  const { binDir } = runtime.paths
  const onPath = (runtime.env.PATH ?? '').split(':').includes(binDir)
  return onPath
    ? { name: 'Bin folder', status: 'ok', detail: `${binDir}, on PATH` }
    : {
        name: 'Bin folder',
        status: 'warn',
        detail: `${binDir} is not on PATH; installed Bins will not be found`,
      }
}

/** Looks for Receipts whose App or Bin was removed by hand. */
async function checkReceipts(runtime: Runtime): Promise<Check> {
  const receipts = await runtime.receipts.list()
  const gone: string[] = []
  for (const receipt of receipts) {
    for (const app of receipt.apps) if (!(await pathExists(app.path))) gone.push(app.path)
    for (const bin of receipt.bins) {
      // A Bin is in place when the link is Pandabrew's and the file behind it exists.
      const linked = (await isLinkTo(bin.path, bin.target)) && (await pathExists(bin.target))
      if (!linked) gone.push(bin.path)
    }
  }
  return gone.length === 0
    ? {
        name: 'Installed Packages',
        status: 'ok',
        detail: `${receipts.length} installed, all in place`,
      }
    : {
        name: 'Installed Packages',
        status: 'warn',
        detail: `missing: ${gone.join(', ')}; reinstall with \`panda install\``,
      }
}

/**
 * Looks for Apps that were replaced but could not go to the Trash, or that an interrupted
 * Install left aside. They are kept on purpose: only the user decides what happens to them.
 */
async function checkReplaced(runtime: Runtime): Promise<Check> {
  const { replacedDir } = runtime.paths
  const kept: string[] = []
  for (const holder of await readdir(replacedDir).catch(() => [])) {
    const holderPath = path.join(replacedDir, holder)
    // Not a folder (or gone already): the user's own file, left alone.
    const entries = await readdir(holderPath).catch(() => undefined)
    if (entries === undefined) continue
    const apps = entries.filter((entry) => entry.endsWith('.app'))
    if (apps.length === 0) {
      // The user moved or deleted what was kept: a holder with nothing but noise goes away.
      if (entries.every((entry) => entry === '.DS_Store'))
        await rm(holderPath, { recursive: true, force: true }).catch(() => {})
      continue
    }
    kept.push(...apps)
  }
  return kept.length === 0
    ? { name: 'Replaced Apps', status: 'ok', detail: 'none kept' }
    : {
        name: 'Replaced Apps',
        status: 'warn',
        detail: `${kept.join(', ')} kept in ${replacedDir}; move them where you want them, or delete them`,
      }
}

/** Turns a failure into one line for the check list. */
function explain(error: unknown): string {
  if (error instanceof PandaError)
    return error.hint === undefined ? error.message : `${error.message} ${error.hint}`
  return String(error)
}

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  constants as fsConstants,
  createReadStream,
  createWriteStream,
  existsSync,
  realpathSync,
} from 'node:fs'
import {
  access,
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { createGunzip } from 'node:zlib'

import { z } from 'zod'

import { PandaError, errorMessage } from '../../core/errors.ts'
import type { PandaErrorCode } from '../../core/errors.ts'
import { exec } from '../../core/exec.ts'
import { clampIdleTimeout, createIdleGuard, toDownloadError } from '../../core/idle.ts'
import { resolvePaths } from '../../core/paths.ts'
import type { Reporter } from '../../core/reporter.ts'

const DEFAULT_REPOSITORY = 'laststance/pandabrew'
const DEFAULT_GITHUB_API_URL = 'https://api.github.com'
const DEFAULT_GITHUB_API_ORIGIN = new URL(DEFAULT_GITHUB_API_URL).origin
const DEFAULT_NPM_REGISTRY_URL = 'https://registry.npmjs.org'
const GITHUB_API_VERSION = '2022-11-28'
const REQUEST_TIMEOUT_MS = 30_000
const VERSION_CHECK_TIMEOUT_MS = 10_000
const PACKAGE_MANAGER_TIMEOUT_MS = 300_000
const MAX_RELEASE_PAGES = 20
const MAX_COMPRESSED_BINARY_BYTES = 256 * 1024 * 1024
const MAX_DECOMPRESSED_BINARY_BYTES = 512 * 1024 * 1024
const MAX_SHA256SUMS_BYTES = 1024 * 1024
const MAX_METADATA_BYTES = 10 * 1024 * 1024
const LOCK_WAIT_TIMEOUT_MS = 5_000
const LOCK_UNREADABLE_GRACE_MS = 2_000
const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const STALE_TEMP_MS = 24 * 60 * 60 * 1000
const LOCK_MAX_AGE_MS = STALE_TEMP_MS
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const STABLE_RELEASE_TAG_PATTERN = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const SHA256_DIGEST_PATTERN = /^sha256:([0-9a-f]{64})$/i
const SHA256SUMS_LINE_PATTERN = /^([0-9a-f]{64})\s+\*?(.+)$/i
const NODE_MODULES_PACKAGE_PATTERN = /(?:^|\/)node_modules\/pandabrew\//
const NPM_GLOBAL_PACKAGE_PATTERN = /(?:^|\/)lib\/node_modules\/pandabrew\//
const PNPM_STORE_SEGMENT_PATTERN =
  /(?:\/node_modules)?\/\.pnpm\/[^/]+(?=\/node_modules\/pandabrew\/)/
const EPHEMERAL_RUNNER_PATTERNS = ['/_npx/', '/pnpm/dlx/', '/.bun/install/cache/', '/bunx-']

const SemverStringSchema = z
  .string()
  .refine((value) => parseSemver(value) !== undefined, 'invalid SemVer')

const ReleaseAssetSchema = z.object({
  name: z.string(),
  size: z.number().nonnegative().default(0),
  browser_download_url: z.string(),
  digest: z.string().nullish(),
})

const GitHubReleaseSchema = z.object({
  tag_name: z.string(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  published_at: z.string().nullable().optional(),
  assets: z.array(ReleaseAssetSchema).default([]),
})

const ReleasesSchema = z.array(GitHubReleaseSchema)

const NpmPackageSchema = z.object({
  'dist-tags': z.object({
    latest: SemverStringSchema,
  }),
})

const PackageManifestSchema = z.object({
  name: z.string(),
  version: SemverStringSchema,
})

const UpdateLockSchema = z.object({
  pid: z.number().int().positive(),
  token: z.string().min(1),
  createdAt: z.number().finite(),
})

type GitHubRelease = z.infer<typeof GitHubReleaseSchema>
type ReleaseAsset = z.infer<typeof ReleaseAssetSchema>

/** Package managers that can install Pandabrew globally from npm. */
type PackageManager = 'npm' | 'pnpm' | 'bun'

/** How this running `panda` process was installed on this Mac. */
type SelfInstall =
  | { kind: 'binary'; target: string; executablePath: string }
  | {
      kind: 'package-manager'
      manager: PackageManager
      packageName: string
      packageJsonPath: string
    }
  | { kind: 'local'; reason: string }

/** What happened when `panda upgrade` checked for a newer Pandabrew. */
export type SelfUpdateOutcome =
  | {
      status: 'updated'
      method: 'binary' | PackageManager
      previous: string
      version: string
      target: string
    }
  | {
      status: 'current'
      method: 'binary' | PackageManager
      version: string
    }
  | {
      status: 'skipped'
      version: string
      reason: string
    }
  | {
      status: 'failed'
      method: 'binary' | PackageManager
      version: string
      code: PandaErrorCode
      message: string
      hint: string | undefined
    }

/** Everything `updateSelf` needs from the command layer or tests. */
export type SelfUpdateContext = {
  currentVersion: string
  install: SelfInstall
  reporter: Reporter
  /** GitHub repository hosting standalone releases; defaults to `laststance/pandabrew`. */
  repository?: string | undefined
  /** Base URL of the GitHub REST API; overridden in tests. */
  releaseApiUrl?: string | undefined
  /** Origin allowed to receive `githubToken`; defaults to `https://api.github.com` and is only overridden in tests. */
  trustedTokenOrigin?: string | undefined
  /** Optional GitHub token to avoid anonymous rate limits when listing releases. */
  githubToken?: string | undefined
  /** Base URL of the npm registry; defaults to env overrides or `https://registry.npmjs.org`. */
  npmRegistryUrl?: string | undefined
  /** Shared folder for package-manager update locks; defaults to `~/.config/.pandabrew/locks`. */
  locksDir?: string | undefined
  /** Milliseconds a binary download may sit idle with no bytes moving before aborting. */
  idleTimeoutMs?: number | undefined
  /** Maximum compressed binary bytes allowed during download; defaults to 256 MiB. */
  maxCompressedBytes?: number | undefined
  /** Maximum decompressed binary bytes allowed during unpack; defaults to 512 MiB. */
  maxDecompressedBytes?: number | undefined
  /** Maximum metadata response bytes allowed from GitHub Releases or npm; defaults to 10 MiB. */
  maxMetadataBytes?: number | undefined
  /** Milliseconds to wait for an active update lock before timing out; defaults to 5s. */
  lockWaitTimeoutMs?: number | undefined
  /** Command runner for binary validation and package-manager installs; replaced in tests. */
  runExec?: typeof exec | undefined
  /** Environment checked for opt-out and npm registry overrides. */
  env?: Record<string, string | undefined> | undefined
}

type ParsedSemver = {
  major: bigint
  minor: bigint
  patch: bigint
  prerelease: (bigint | string)[]
}

const PACKAGE_MANAGER_COMMANDS: Record<
  PackageManager,
  (packageName: string, version: string) => { command: string; args: string[] }
> = {
  npm: (packageName, version) => ({
    command: 'npm',
    args: ['install', '--global', `${packageName}@${version}`],
  }),
  pnpm: (packageName, version) => ({
    command: 'pnpm',
    args: ['add', '--global', `${packageName}@${version}`],
  }),
  bun: (packageName, version) => ({
    command: 'bun',
    args: ['add', '--global', `${packageName}@${version}`],
  }),
}

/**
 * Compares two strict SemVer 2.0.0 strings and reports whether `candidate` is newer than `current`.
 *
 * Used by both standalone GitHub release selection and npm dist-tag checks so multi-digit
 * versions (`0.10.0 > 0.2.0`) and prereleases follow SemVer 2.0.0 precedence while invalid
 * inputs never trigger an update.
 *
 * @param candidate - Version offered by a Release or npm registry.
 * @param current - Version of the running Pandabrew CLI.
 * @returns `true` only when both strings are valid SemVer 2.0.0 and `candidate > current`.
 *
 * @example
 * ```ts
 * isNewerVersion('0.10.0', '0.2.0') // true
 * isNewerVersion('0.2.0', '0.2.0') // false
 * ```
 */
export function isNewerVersion(candidate: string, current: string): boolean {
  const next = parseSemver(candidate)
  const base = parseSemver(current)
  if (next === undefined || base === undefined) return false

  if (next.major !== base.major) return next.major > base.major
  if (next.minor !== base.minor) return next.minor > base.minor
  if (next.patch !== base.patch) return next.patch > base.patch

  return comparePrerelease(next.prerelease, base.prerelease) > 0
}

/**
 * Determines how the running Pandabrew CLI was installed so `updateSelf` picks the right updater.
 *
 * Called once by `selfUpdateContext` in `src/commands/runtime.ts`. Resolves symlinks via
 * `realpathSync` so invoking `pandabrew` replaces the real `panda` binary rather than
 * clobbering the alias symlink, and recognizes global package-manager paths vs local checkouts.
 *
 * @param input - Build target, executable path, script entry path, and process environment.
 * @returns A discriminated union identifying standalone binary, package manager, or local run.
 *
 * @example
 * ```ts
 * detectInstallation({ binaryTarget: 'darwin-arm64', execPath: '/Users/you/.local/bin/panda', entryPath: undefined, env: {} })
 * ```
 */
export function detectInstallation(input: {
  binaryTarget: string | undefined
  execPath: string
  entryPath: string | undefined
  packagesDir?: string | undefined
  env: Record<string, string | undefined>
}): SelfInstall {
  if (input.binaryTarget !== undefined) {
    const executablePath = safeRealpath(input.execPath)
    if (isManagedPackageBin(executablePath, input.packagesDir)) {
      return { kind: 'local', reason: 'managed by a Package Receipt' }
    }
    return {
      kind: 'binary',
      target: input.binaryTarget,
      executablePath,
    }
  }

  if (input.entryPath === undefined || input.entryPath === '') {
    return { kind: 'local', reason: 'running from a local build' }
  }

  const resolvedEntry = safeRealpath(input.entryPath)
  if (!NODE_MODULES_PACKAGE_PATTERN.test(resolvedEntry)) {
    return { kind: 'local', reason: 'running from a local build' }
  }

  if (EPHEMERAL_RUNNER_PATTERNS.some((pattern) => resolvedEntry.includes(pattern))) {
    return { kind: 'local', reason: 'running from a temporary package runner' }
  }

  const manager = detectGlobalPackageManager(resolvedEntry, input.env)
  const packageJsonPath = manager === undefined ? undefined : resolvePackageJsonPath(resolvedEntry)
  if (manager === undefined || packageJsonPath === undefined) {
    return { kind: 'local', reason: 'running from a local installation' }
  }

  return {
    kind: 'package-manager',
    manager,
    packageName: 'pandabrew',
    packageJsonPath,
  }
}

/**
 * Checks whether the user disabled automatic Pandabrew self-updates via `PANDABREW_NO_SELF_UPDATE`.
 *
 * Called at the start of `updateSelf` so CI jobs and automated tests can isolate Package upgrades
 * from Pandabrew self-update network calls.
 *
 * @param env - Environment variables to inspect.
 * @returns `true` when `PANDABREW_NO_SELF_UPDATE` is set to anything other than `""`, `"0"`, or `"false"`.
 *
 * @example
 * ```ts
 * isSelfUpdateDisabled({ PANDABREW_NO_SELF_UPDATE: '1' }) // true
 * isSelfUpdateDisabled({ PANDABREW_NO_SELF_UPDATE: 'false' }) // false
 * ```
 */
export function isSelfUpdateDisabled(env: Record<string, string | undefined>): boolean {
  const value = env.PANDABREW_NO_SELF_UPDATE?.trim().toLowerCase()
  return value !== undefined && value !== '' && value !== '0' && value !== 'false'
}

/**
 * Checks for and applies a Pandabrew self-update matching how the CLI was installed.
 *
 * Called by `panda upgrade` when no Package names are given. Never throws an expected
 * failure: errors are caught and returned as `{ status: 'failed', ... }` so Package
 * upgrades still proceed afterwards.
 *
 * @param context - Current version, detected installation kind, reporter, and overrides.
 * @returns Whether Pandabrew was updated, already current, skipped, or failed.
 *
 * @example
 * ```ts
 * const self = await updateSelf(selfUpdateContext(runtime, token))
 * ```
 */
export async function updateSelf(context: SelfUpdateContext): Promise<SelfUpdateOutcome> {
  if (isSelfUpdateDisabled(context.env ?? {})) {
    return {
      status: 'skipped',
      version: context.currentVersion,
      reason: 'disabled by PANDABREW_NO_SELF_UPDATE',
    }
  }

  if (context.install.kind === 'local') {
    return {
      status: 'skipped',
      version: context.currentVersion,
      reason: context.install.reason,
    }
  }

  const method = context.install.kind === 'binary' ? 'binary' : context.install.manager
  try {
    if (context.install.kind === 'binary') {
      return await updateBinary(context, context.install)
    }
    return await updatePackageManager(context, context.install)
  } catch (error) {
    const failure =
      error instanceof PandaError
        ? error
        : new PandaError('SYSTEM_ERROR', errorMessage(error), { cause: error })
    return {
      status: 'failed',
      method,
      version: context.currentVersion,
      code: failure.code,
      message: failure.message,
      hint: failure.hint,
    }
  }
}

async function updateBinary(
  context: SelfUpdateContext,
  install: Extract<SelfInstall, { kind: 'binary' }>,
): Promise<SelfUpdateOutcome> {
  // Capture executable identity before any network request so a concurrent replacement during release lookup is detected.
  const initialIdentity = await readFileIdentity(install.executablePath)
  if (initialIdentity === undefined) {
    throw new PandaError('SYSTEM_ERROR', `Could not inspect ${install.executablePath}.`, {
      hint: 'Check that the Pandabrew binary exists and run `panda upgrade` again.',
    })
  }
  const userAgent = `pandabrew/${context.currentVersion}`
  const releases = await fetchReleases(context, userAgent)
  const assetName = `panda-${install.target}.gz`
  const selected = selectLatestRelease(releases, context.currentVersion, assetName)
  if (selected.kind === 'current') {
    return { status: 'current', method: 'binary', version: context.currentVersion }
  }
  if (selected.kind === 'missing-asset') {
    return {
      status: 'skipped',
      version: context.currentVersion,
      reason: `no ${install.target} binary published for ${selected.version}`,
    }
  }

  await assertWritableDir(install.executablePath)
  const execDir = path.dirname(install.executablePath)
  const execBase = path.basename(install.executablePath)
  await removeStaleSelfUpdateTemps(execDir, execBase)
  assertSafeHttpUrl(
    selected.asset.browser_download_url,
    `Download URL for ${selected.asset.name}`,
    'GITHUB_ERROR',
  )
  const expectedSha256 = await resolveExpectedSha256(selected.release, selected.asset, userAgent)

  context.reporter.step(`Updating Pandabrew ${context.currentVersion} → ${selected.version}`)
  const suffix = `${process.pid}-${randomBytes(6).toString('hex')}`
  // Prefix with `.` so an uncatchable SIGKILL never leaves an executable matching `panda*` on PATH.
  const downloadPath = path.join(execDir, `.${execBase}.panda-dl-${suffix}`)
  const stagedPath = path.join(execDir, `.${execBase}.panda-new-${suffix}`)
  const lockPath = path.join(execDir, `.${execBase}.panda-update-lock`)
  const runExec = context.runExec ?? exec
  const maxCompressedBytes = context.maxCompressedBytes ?? MAX_COMPRESSED_BINARY_BYTES
  const maxDecompressedBytes = context.maxDecompressedBytes ?? MAX_DECOMPRESSED_BINARY_BYTES
  const lockWaitTimeoutMs = context.lockWaitTimeoutMs ?? LOCK_WAIT_TIMEOUT_MS

  let committed: { status: 'updated' | 'current'; version: string }
  try {
    const actualSha256 = await downloadWithSha256(
      selected.asset.browser_download_url,
      downloadPath,
      {
        assetName: selected.asset.name,
        assetSize: selected.asset.size,
        maxCompressedBytes,
        userAgent,
        idleTimeoutMs: context.idleTimeoutMs,
        reporter: context.reporter,
      },
    )

    if (!timingSafeEqual(Buffer.from(actualSha256, 'hex'), Buffer.from(expectedSha256, 'hex'))) {
      throw new PandaError(
        'CHECKSUM_MISMATCH',
        `Checksum mismatch for ${selected.asset.name} (expected ${expectedSha256}, got ${actualSha256}).`,
      )
    }

    const mode = await resolveExecutableMode(install.executablePath)
    await decompressFile(downloadPath, stagedPath, mode, selected.asset.name, maxDecompressedBytes)
    await rm(downloadPath, { force: true })

    await verifyStagedBinary(stagedPath, selected.version, runExec)
    const stagedIdentity = await readFileIdentity(stagedPath)
    if (stagedIdentity === undefined) {
      throw new PandaError('SYSTEM_ERROR', `Staged binary disappeared before installation.`)
    }
    committed = await withUpdateLock(
      lockPath,
      install.executablePath,
      lockWaitTimeoutMs,
      async (verifyLock) => {
        // Verify file identity before executing the destination binary so a replaced executable is never run.
        await assertDestinationUnchanged(install.executablePath, initialIdentity)
        // Re-verify the on-disk binary version inside the lock before replacing it.
        const onDiskVersion = await readOnDiskBinaryVersion(install.executablePath, runExec)
        if (onDiskVersion === undefined) {
          throw new PandaError(
            'SYSTEM_ERROR',
            `Could not verify the current binary at ${install.executablePath} before replacing it.`,
            { hint: 'Check that the file is Pandabrew and run `panda upgrade` again.' },
          )
        }
        if (!isNewerVersion(selected.version, onDiskVersion)) {
          return { status: 'current', version: onDiskVersion }
        }
        // Recheck destination and staged file identities immediately before committing.
        await assertDestinationUnchanged(install.executablePath, initialIdentity)
        if (!sameFileIdentity(await readFileIdentity(stagedPath), stagedIdentity)) {
          throw new PandaError(
            'SYSTEM_ERROR',
            'Staged Pandabrew binary changed after verification.',
            { hint: 'Run `panda upgrade` again.' },
          )
        }
        await verifyLock()
        await rename(stagedPath, install.executablePath)
        return { status: 'updated', version: selected.version }
      },
    )
  } finally {
    await rm(downloadPath, { force: true }).catch(() => {})
    await rm(stagedPath, { force: true }).catch(() => {})
  }

  if (committed.status === 'current') {
    return { status: 'current', method: 'binary', version: committed.version }
  }

  context.reporter.done(install.executablePath)
  context.reporter.success(`Pandabrew updated to ${committed.version}`)
  return {
    status: 'updated',
    method: 'binary',
    previous: context.currentVersion,
    version: committed.version,
    target: install.executablePath,
  }
}

async function updatePackageManager(
  context: SelfUpdateContext,
  install: Extract<SelfInstall, { kind: 'package-manager' }>,
): Promise<SelfUpdateOutcome> {
  const runExec = context.runExec ?? exec
  const globalRoot = await resolvePackageManagerGlobalRoot(install.manager, context.env, runExec)
  if (!matchesGlobalPackageRoot(install.packageJsonPath, globalRoot, install.packageName)) {
    return {
      status: 'skipped',
      version: context.currentVersion,
      reason: `not installed in the active ${install.manager} global folder (${globalRoot})`,
    }
  }

  const npmBase = await resolveNpmRegistryUrl(context, install.manager, runExec)
  assertSafeHttpUrl(npmBase, 'The npm registry URL', 'SYSTEM_ERROR')
  const userAgent = `pandabrew/${context.currentVersion}`
  const maxMetadataBytes = context.maxMetadataBytes ?? MAX_METADATA_BYTES
  const latest = await fetchNpmLatest(
    npmBase,
    install.packageName,
    userAgent,
    maxMetadataBytes,
    install.manager,
    runExec,
  )
  if (!isNewerVersion(latest, context.currentVersion)) {
    return { status: 'current', method: install.manager, version: context.currentVersion }
  }

  // Derive the lock from the global installation root itself so separate PANDABREW_HOME values still serialize.
  const lockPath = await packageManagerLockPath(globalRoot, context.locksDir)
  await removeStaleLockTemps(lockPath)
  const lockWaitTimeoutMs = context.lockWaitTimeoutMs ?? LOCK_WAIT_TIMEOUT_MS
  const committed = await withUpdateLock(
    lockPath,
    install.packageJsonPath,
    lockWaitTimeoutMs,
    async (verifyLock) => {
      // Re-check package.json inside the lock so uninstalled/corrupt installs abort and concurrent wins stay intact.
      const onDiskVersion = await readOnDiskPackageVersion(
        install.packageJsonPath,
        install.packageName,
      )
      if (onDiskVersion === undefined) {
        throw new PandaError(
          'SYSTEM_ERROR',
          `Could not verify the installed Pandabrew version at ${install.packageJsonPath}.`,
          { hint: 'Check your global Pandabrew installation and try again.' },
        )
      }
      if (!isNewerVersion(latest, onDiskVersion)) {
        return { status: 'current' as const, version: onDiskVersion }
      }
      await verifyLock()
      return runPackageManagerInstall({
        context,
        install,
        latest,
        npmBase,
        runExec,
      })
    },
  )

  if (committed.status === 'current') {
    return { status: 'current', method: install.manager, version: committed.version }
  }

  context.reporter.done(committed.target)
  context.reporter.success(`Pandabrew updated to ${committed.version}`)
  return {
    status: 'updated',
    method: install.manager,
    previous: context.currentVersion,
    version: committed.version,
    target: committed.target,
  }
}

async function runPackageManagerInstall(options: {
  context: SelfUpdateContext
  install: Extract<SelfInstall, { kind: 'package-manager' }>
  latest: string
  npmBase: string
  runExec: typeof exec
}): Promise<{ status: 'updated'; version: string; target: string }> {
  const { context, install, latest, npmBase, runExec } = options
  const baseCommand = PACKAGE_MANAGER_COMMANDS[install.manager](install.packageName, latest)
  // Always pin --registry so metadata lookup and installation can never hit different registries.
  const args = [...baseCommand.args, `--registry=${npmBase}`]
  const command = baseCommand.command
  const displayArgs = [...baseCommand.args, `--registry=${redactUrlForDisplay(npmBase)}`]
  const commandLine = `${command} ${displayArgs.join(' ')}`
  context.reporter.step(`Updating Pandabrew ${context.currentVersion} → ${latest}`)

  // Run in homedir so an untrusted project .npmrc, bunfig.toml, or pnpm-workspace.yaml in cwd cannot interfere.
  const result = await runExec(command, args, {
    cwd: os.homedir(),
    timeoutMs: PACKAGE_MANAGER_TIMEOUT_MS,
  })
  if (result.code !== 0) {
    const rawDetail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`
    const detail = sanitizeTextUrls(rawDetail)
    throw new PandaError('SYSTEM_ERROR', `${commandLine} failed: ${detail}`, {
      hint: `Run \`${commandLine}\` yourself to see the full output.`,
    })
  }

  const installedVersion = await verifyInstalledPackageVersion(
    install.packageJsonPath,
    install.packageName,
    latest,
    commandLine,
  )
  return { status: 'updated', version: installedVersion, target: commandLine }
}

function parseSemver(version: string): ParsedSemver | undefined {
  const match = SEMVER_PATTERN.exec(version)
  if (match === null) return undefined
  const [, majorText, minorText, patchText, preText] = match
  if (majorText === undefined || minorText === undefined || patchText === undefined) {
    return undefined
  }

  const prerelease: (bigint | string)[] = []
  if (preText !== undefined) {
    for (const identifier of preText.split('.')) {
      if (!/^\d+$/.test(identifier)) {
        prerelease.push(identifier)
        continue
      }
      // SemVer 2.0.0 forbids leading zeros in numeric prerelease identifiers.
      if (identifier.length > 1 && identifier.startsWith('0')) return undefined
      prerelease.push(BigInt(identifier))
    }
  }

  return {
    major: BigInt(majorText),
    minor: BigInt(minorText),
    patch: BigInt(patchText),
    prerelease,
  }
}

function comparePrereleaseIdentifier(
  left: bigint | string | undefined,
  right: bigint | string | undefined,
): number {
  if (left === right) return 0
  if (left === undefined) return -1
  if (right === undefined) return 1
  // Numeric identifiers always have lower precedence than non-numeric identifiers.
  if (typeof left === 'bigint' && typeof right === 'string') return -1
  if (typeof left === 'string' && typeof right === 'bigint') return 1
  return left > right ? 1 : -1
}

function comparePrerelease(left: (bigint | string)[], right: (bigint | string)[]): number {
  if (left.length === 0 && right.length === 0) return 0
  // A stable version always has higher precedence than a prerelease of the same core version.
  if (left.length === 0) return 1
  if (right.length === 0) return -1

  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index++) {
    const diff = comparePrereleaseIdentifier(left[index], right[index])
    if (diff !== 0) return diff
  }
  return 0
}

function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath)
  } catch {
    return filePath
  }
}

function isManagedPackageBin(executablePath: string, packagesDir: string | undefined): boolean {
  if (isInsidePackagesDir(executablePath, packagesDir)) return true
  // Also recognize `<home>/packages/<name>/<ver>/bin/<bin>` when a sibling Receipt exists under another PANDABREW_HOME.
  const binDir = path.dirname(executablePath)
  if (path.basename(binDir) !== 'bin') return false
  const versionDir = path.dirname(binDir)
  const packageDir = path.dirname(versionDir)
  const packagesRoot = path.dirname(packageDir)
  if (path.basename(packagesRoot) !== 'packages') return false
  const packageName = path.basename(packageDir)
  const homeDir = path.dirname(packagesRoot)
  if (packageName === '' || homeDir === packagesRoot) return false
  return existsSync(path.join(homeDir, 'receipts', `${packageName}.json`))
}

function isInsidePackagesDir(executablePath: string, packagesDir: string | undefined): boolean {
  if (packagesDir === undefined || packagesDir === '') return false
  const root = safeRealpath(packagesDir).replace(/\/+$/, '')
  return root !== '' && executablePath.startsWith(`${root}/`)
}

function detectGlobalPackageManager(
  resolvedEntry: string,
  env: Record<string, string | undefined>,
): PackageManager | undefined {
  if (resolvedEntry.includes('/pnpm/global/') || matchesPnpmHome(resolvedEntry, env)) return 'pnpm'
  if (resolvedEntry.includes('/.bun/install/global/') || matchesBunInstall(resolvedEntry, env)) {
    return 'bun'
  }
  if (NPM_GLOBAL_PACKAGE_PATTERN.test(resolvedEntry) || matchesNpmPrefix(resolvedEntry, env)) {
    return 'npm'
  }
  return undefined
}

function matchesPnpmHome(resolvedEntry: string, env: Record<string, string | undefined>): boolean {
  const pnpmHome = env.PNPM_HOME?.trim()
  if (pnpmHome === undefined || pnpmHome === '') return false
  const resolvedHome = safeRealpath(pnpmHome).replace(/\/+$/, '')
  return (
    resolvedHome !== '' &&
    resolvedEntry.startsWith(`${resolvedHome}/`) &&
    (resolvedEntry.includes('/.pnpm/') || resolvedEntry.startsWith(`${resolvedHome}/global/`))
  )
}

function matchesBunInstall(
  resolvedEntry: string,
  env: Record<string, string | undefined>,
): boolean {
  const bunInstall = env.BUN_INSTALL?.trim()
  if (bunInstall === undefined || bunInstall === '') return false
  const resolvedRoot = safeRealpath(
    path.join(bunInstall, 'install', 'global', 'node_modules'),
  ).replace(/\/+$/, '')
  return resolvedRoot !== '' && resolvedEntry.startsWith(`${resolvedRoot}/pandabrew/`)
}

function matchesNpmPrefix(resolvedEntry: string, env: Record<string, string | undefined>): boolean {
  const rawPrefix = env.npm_config_prefix?.trim()
  if (rawPrefix === undefined || rawPrefix === '') return false
  const resolvedPrefix = safeRealpath(rawPrefix).replace(/\/+$/, '')
  if (resolvedPrefix === '') return false
  return (
    resolvedEntry.startsWith(`${resolvedPrefix}/lib/node_modules/pandabrew/`) ||
    resolvedEntry.startsWith(`${resolvedPrefix}/node_modules/pandabrew/`)
  )
}

function resolvePackageJsonPath(resolvedEntry: string): string | undefined {
  // Collapse pnpm's versioned `.pnpm/<pkg>@<ver>` store segment to the unversioned global symlink.
  const normalized = resolvedEntry.replace(PNPM_STORE_SEGMENT_PATTERN, '')
  const marker = '/node_modules/pandabrew/'
  const index = normalized.lastIndexOf(marker)
  if (index === -1) return undefined
  return `${normalized.slice(0, index)}${marker}package.json`
}

async function fetchReleases(
  context: SelfUpdateContext,
  userAgent: string,
): Promise<GitHubRelease[]> {
  const repository = context.repository ?? DEFAULT_REPOSITORY
  const apiBase = (context.releaseApiUrl || DEFAULT_GITHUB_API_URL).replace(/\/+$/, '')
  const apiOrigin = assertSafeHttpUrl(apiBase, 'Release API URL', 'GITHUB_ERROR').origin
  const trustedOrigin = context.trustedTokenOrigin ?? DEFAULT_GITHUB_API_ORIGIN
  const maxMetadataBytes = context.maxMetadataBytes ?? MAX_METADATA_BYTES
  const releases: GitHubRelease[] = []
  const visited = new Set<string>()

  let url: string | undefined = `${apiBase}/repos/${repository}/releases?per_page=100`
  // Only send the user's GitHub token to the trusted API origin so env overrides cannot exfiltrate it.
  let useToken = Boolean(context.githubToken) && apiOrigin === trustedOrigin

  while (url !== undefined) {
    if (visited.has(url)) {
      throw new PandaError('GITHUB_ERROR', 'GitHub returned a cyclic pagination URL.')
    }
    if (visited.size >= MAX_RELEASE_PAGES) {
      throw new PandaError('GITHUB_ERROR', 'GitHub returned too many release pages.')
    }
    visited.add(url)

    const page = await fetchReleasesPage({
      url,
      userAgent,
      token: context.githubToken,
      useToken,
      maxMetadataBytes,
    })
    useToken = page.usedToken
    releases.push(...page.releases)
    url = parseNextPageUrl(page.linkHeader, apiOrigin)
  }

  return releases
}

async function fetchReleasesPage(options: {
  url: string
  userAgent: string
  token: string | undefined
  useToken: boolean
  maxMetadataBytes: number
}): Promise<{ releases: GitHubRelease[]; linkHeader: string | null; usedToken: boolean }> {
  let response = await sendGitHubRequest(
    options.url,
    options.userAgent,
    options.useToken ? options.token : undefined,
  )
  let usedToken = options.useToken

  // The Pandabrew release repository is public: retry unauthenticated if the user's token cannot read it.
  if (usedToken && (response.status === 401 || response.status === 403)) {
    await response.body?.cancel().catch(() => {})
    usedToken = false
    response = await sendGitHubRequest(options.url, options.userAgent, undefined)
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if (
      response.status === 429 ||
      (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')
    ) {
      throw new PandaError('GITHUB_ERROR', "GitHub's rate limit is used up.", {
        hint: 'Wait a few minutes and try again.',
      })
    }
    throw new PandaError(
      'GITHUB_ERROR',
      `GitHub returned ${response.status} for Pandabrew releases.`,
    )
  }

  const text = await readLimitedText(
    response,
    options.maxMetadataBytes,
    'GitHub release metadata',
    'GITHUB_ERROR',
  )
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch (error) {
    throw new PandaError('GITHUB_ERROR', 'GitHub returned invalid release metadata.', {
      cause: error,
    })
  }
  const parsed = ReleasesSchema.safeParse(body)
  if (!parsed.success) {
    throw new PandaError('GITHUB_ERROR', 'GitHub returned invalid release metadata.', {
      cause: parsed.error,
    })
  }

  return {
    releases: parsed.data,
    linkHeader: response.headers.get('link'),
    usedToken,
  }
}

async function sendGitHubRequest(
  url: string,
  userAgent: string,
  token: string | undefined,
): Promise<Response> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': userAgent,
    'x-github-api-version': GITHUB_API_VERSION,
  }
  if (token !== undefined && token !== '') {
    headers.authorization = `Bearer ${token}`
  }

  return fetchWithSafeRedirects(url, {
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    label: 'Release API URL',
    target: 'GitHub',
    code: 'GITHUB_ERROR',
  })
}

function parseNextPageUrl(linkHeader: string | null, apiOrigin: string): string | undefined {
  if (linkHeader === null || linkHeader === '') return undefined
  for (const part of linkHeader.split(',')) {
    const match = /^<([^>]+)>\s*;\s*rel="next"(?:\s*;.*)?$/.exec(part.trim())
    const rawUrl = match?.[1]
    if (rawUrl === undefined) continue
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch (error) {
      throw new PandaError('GITHUB_ERROR', 'GitHub returned an invalid pagination URL.', {
        cause: error,
      })
    }
    if (parsed.origin !== apiOrigin) {
      throw new PandaError('GITHUB_ERROR', 'GitHub returned an invalid pagination URL.')
    }
    return parsed.href
  }
  return undefined
}

type ReleaseSelection =
  | { kind: 'update'; release: GitHubRelease; version: string; asset: ReleaseAsset }
  | { kind: 'missing-asset'; version: string }
  | { kind: 'current' }

function selectLatestRelease(
  releases: GitHubRelease[],
  currentVersion: string,
  assetName: string,
): ReleaseSelection {
  const candidates = newerStableReleases(releases, currentVersion)
  let selected: { release: GitHubRelease; version: string; asset: ReleaseAsset } | undefined
  let latestMissingVersion: string | undefined

  for (const candidate of candidates) {
    const asset = candidate.release.assets.find((entry) => entry.name === assetName)
    if (asset === undefined) {
      latestMissingVersion = pickNewerVersion(latestMissingVersion, candidate.version)
      continue
    }
    if (selected === undefined || isNewerVersion(candidate.version, selected.version)) {
      selected = { release: candidate.release, version: candidate.version, asset }
    }
  }

  if (selected !== undefined) return { kind: 'update', ...selected }
  if (latestMissingVersion !== undefined) {
    return { kind: 'missing-asset', version: latestMissingVersion }
  }
  return { kind: 'current' }
}

function newerStableReleases(
  releases: GitHubRelease[],
  currentVersion: string,
): { release: GitHubRelease; version: string }[] {
  const result: { release: GitHubRelease; version: string }[] = []
  for (const release of releases) {
    if (release.draft || release.prerelease || !release.published_at) continue
    const version = parseStableReleaseTag(release.tag_name)
    if (version !== undefined && isNewerVersion(version, currentVersion)) {
      result.push({ release, version })
    }
  }
  return result
}

function pickNewerVersion(current: string | undefined, candidate: string): string {
  if (current === undefined || isNewerVersion(candidate, current)) return candidate
  return current
}

function parseStableReleaseTag(tag: string): string | undefined {
  const match = STABLE_RELEASE_TAG_PATTERN.exec(tag)
  if (match === null) return undefined
  return `${match[1]}.${match[2]}.${match[3]}`
}

function assertSafeHttpUrl(rawUrl: string, label: string, code: PandaErrorCode): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch (error) {
    throw new PandaError(code, `${label} is not a valid URL.`, { cause: error })
  }
  if (parsed.protocol === 'https:') return parsed
  // Allow plaintext HTTP only for local test servers bound to loopback.
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return parsed
  }
  throw new PandaError(code, `${label} must use HTTPS (got ${parsed.protocol}).`)
}

async function removeStaleSelfUpdateTemps(
  execDir: string,
  execBase: string,
  nowMs = Date.now(),
): Promise<void> {
  const escapedBase = execBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Match only exact generated temp and lock-init names so user files are never deleted.
  const pattern = new RegExp(
    `^\\.${escapedBase}\\.(?:panda-(?:dl|new)|panda-update-lock(?:\\.reclaim)?\\.init)-\\d+-[0-9a-f]{12}$`,
  )
  await removeStaleMatchingFiles(execDir, pattern, nowMs)
}

async function removeStaleLockTemps(lockPath: string, nowMs = Date.now()): Promise<void> {
  const escapedBase = path.basename(lockPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`^${escapedBase}(?:\\.reclaim)?\\.init-\\d+-[0-9a-f]{12}$`)
  await removeStaleMatchingFiles(path.dirname(lockPath), pattern, nowMs)
}

async function removeStaleMatchingFiles(
  dir: string,
  pattern: RegExp,
  nowMs: number,
): Promise<void> {
  const entries = await readdir(dir).catch(() => undefined)
  if (entries === undefined) return
  for (const name of entries) {
    if (!pattern.test(name)) continue
    const entryPath = path.join(dir, name)
    const info = await lstat(entryPath).catch(() => undefined)
    if (info !== undefined && info.isFile() && nowMs - info.mtimeMs > STALE_TEMP_MS) {
      await rm(entryPath, { force: true }).catch(() => {})
    }
  }
}

function redactUrlForDisplay(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const pathname = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.origin}${pathname}`
  } catch {
    // Fail closed if URL parsing fails (e.g. malformed port or brackets): strip userinfo and query/fragment.
    return rawUrl
      .replace(/^(https?:\/\/)[^/@\s]+@/i, '$1')
      .replace(/[?#].*$/, '')
      .replace(/\/+$/, '')
  }
}

function sanitizeTextUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s'"<>]+/gi, (match) => {
    const trailing = /[,.;:)\]`]+$/.exec(match)?.[0] ?? ''
    const core = trailing === '' ? match : match.slice(0, -trailing.length)
    return `${redactUrlForDisplay(core)}${trailing}`
  })
}

async function fetchWithSafeRedirects(
  initialUrl: string,
  options: {
    headers: Record<string, string>
    signal: AbortSignal
    label: string
    target: string
    code: PandaErrorCode
    onError?: (error: unknown) => never
  },
): Promise<Response> {
  const initialOrigin = assertSafeHttpUrl(initialUrl, options.label, options.code).origin
  let currentUrl = initialUrl

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = assertSafeHttpUrl(currentUrl, options.label, options.code)
    const headers = { ...options.headers }
    // Never forward Authorization across origins on a redirect hop.
    if (parsed.origin !== initialOrigin) {
      delete headers.authorization
    }
    const response = await fetch(currentUrl, {
      headers,
      redirect: 'manual',
      signal: options.signal,
    }).catch((error: unknown) => {
      if (options.onError !== undefined) options.onError(error)
      throw unreachableError(options.code, options.target, error)
    })

    if (!REDIRECT_STATUSES.has(response.status)) return response

    const location = response.headers.get('location')
    await response.body?.cancel().catch(() => {})
    if (location === null || location === '') {
      throw new PandaError(options.code, `${options.label} redirected without a Location header.`)
    }
    if (hop === MAX_REDIRECTS) {
      throw new PandaError(options.code, `${options.label} redirected too many times.`)
    }
    try {
      currentUrl = new URL(location, currentUrl).href
    } catch (error) {
      throw new PandaError(options.code, `${options.label} returned an invalid redirect URL.`, {
        cause: error,
      })
    }
  }

  throw new PandaError(options.code, `${options.label} redirected too many times.`)
}

type FileIdentity = { dev: number; ino: number; size: number; mtimeMs: number }

async function readFileIdentity(filePath: string): Promise<FileIdentity | undefined> {
  const info = await stat(filePath).catch(() => undefined)
  return info === undefined
    ? undefined
    : { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs }
}

function sameFileIdentity(
  left: FileIdentity | undefined,
  right: FileIdentity | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs
  )
}

async function assertDestinationUnchanged(
  executablePath: string,
  initialIdentity: FileIdentity,
): Promise<void> {
  if (!sameFileIdentity(await readFileIdentity(executablePath), initialIdentity)) {
    throw new PandaError('CONFLICT', `${executablePath} changed while Pandabrew was downloading.`, {
      hint: 'Run `panda upgrade` again to verify and update the current binary.',
    })
  }
}

async function assertWritableDir(executablePath: string): Promise<void> {
  try {
    await access(path.dirname(executablePath), fsConstants.W_OK)
  } catch (error) {
    throw new PandaError('SYSTEM_ERROR', `No permission to write ${executablePath}.`, {
      hint: 'Update permissions or reinstall Pandabrew into a writable folder.',
      cause: error,
    })
  }
}

async function resolveExpectedSha256(
  release: GitHubRelease,
  asset: ReleaseAsset,
  userAgent: string,
): Promise<string> {
  const fromDigest =
    typeof asset.digest === 'string' ? SHA256_DIGEST_PATTERN.exec(asset.digest)?.[1] : undefined
  if (fromDigest !== undefined) return fromDigest.toLowerCase()

  const sumsAsset = release.assets.find((candidate) => candidate.name === 'SHA256SUMS')
  if (sumsAsset !== undefined) {
    if (sumsAsset.size > MAX_SHA256SUMS_BYTES) {
      throw new PandaError('GITHUB_ERROR', 'SHA256SUMS exceeded its size limit.')
    }
    assertSafeHttpUrl(sumsAsset.browser_download_url, 'SHA256SUMS download URL', 'GITHUB_ERROR')
    // Public release asset download: validate every redirect hop and omit Authorization.
    const response = await fetchWithSafeRedirects(sumsAsset.browser_download_url, {
      headers: { 'user-agent': userAgent },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      label: 'SHA256SUMS download URL',
      target: 'GitHub',
      code: 'GITHUB_ERROR',
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new PandaError(
        'GITHUB_ERROR',
        `Downloading SHA256SUMS failed with status ${response.status}.`,
      )
    }
    const text = await readLimitedText(response, MAX_SHA256SUMS_BYTES, 'SHA256SUMS', 'GITHUB_ERROR')
    const fromSums = parseSha256Sums(text, asset.name)
    if (fromSums !== undefined) return fromSums
  }

  throw new PandaError(
    'CHECKSUM_MISMATCH',
    `Release ${release.tag_name} has no SHA-256 checksum for ${asset.name}.`,
  )
}

function parseSha256Sums(content: string, assetName: string): string | undefined {
  for (const line of content.split(/\r?\n/)) {
    const match = SHA256SUMS_LINE_PATTERN.exec(line.trim())
    if (match === null) continue
    const [, hex, fileName] = match
    if (hex !== undefined && fileName?.trim() === assetName) {
      return hex.toLowerCase()
    }
  }
  return undefined
}

async function readValidatedContentLength(
  response: Response,
  maxBytes: number,
  limitMessage: string,
  code: PandaErrorCode,
): Promise<number> {
  const contentLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new PandaError(code, limitMessage)
  }
  return Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0
}

async function readLimitedText(
  response: Response,
  maxBytes: number,
  label: string,
  code: PandaErrorCode,
): Promise<string> {
  const limitMessage = `${label} exceeded its size limit.`
  await readValidatedContentLength(response, maxBytes, limitMessage, code)
  if (response.body === null) return ''

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new PandaError(code, limitMessage)
      }
      chunks.push(value)
    }
  } catch (error) {
    if (error instanceof PandaError) throw error
    throw unreachableError(code, label, error)
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function downloadWithSha256(
  url: string,
  destination: string,
  options: {
    assetName: string
    assetSize: number
    maxCompressedBytes: number
    userAgent: string
    idleTimeoutMs: number | undefined
    reporter: Reporter
  },
): Promise<string> {
  assertSafeHttpUrl(url, `Download URL for ${options.assetName}`, 'GITHUB_ERROR')
  if (options.assetSize > options.maxCompressedBytes) {
    throw new PandaError(
      'GITHUB_ERROR',
      `Download of ${options.assetName} exceeded its size limit.`,
    )
  }
  const maxBytes =
    options.assetSize > 0
      ? Math.min(options.assetSize, options.maxCompressedBytes)
      : options.maxCompressedBytes

  const guard = createIdleGuard(clampIdleTimeout(options.idleTimeoutMs), 'download')
  try {
    const response = await fetchWithSafeRedirects(url, {
      headers: {
        accept: 'application/octet-stream',
        'user-agent': options.userAgent,
      },
      signal: guard.signal,
      label: `Download URL for ${options.assetName}`,
      target: 'GitHub',
      code: 'GITHUB_ERROR',
      onError: (error) => {
        if (guard.timedOut()) throw guard.error()
        throw unreachableError('GITHUB_ERROR', 'GitHub', error)
      },
    })

    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new PandaError('GITHUB_ERROR', `The download failed with status ${response.status}.`)
    }
    if (response.body === null) {
      throw new PandaError('GITHUB_ERROR', 'The download has no content.')
    }

    const headerBytes = await readValidatedContentLength(
      response,
      maxBytes,
      `Download of ${options.assetName} exceeded its size limit.`,
      'GITHUB_ERROR',
    )

    guard.touch()
    const totalBytes = options.assetSize > 0 ? options.assetSize : headerBytes
    const progress = options.reporter.progress(`Downloaded ${options.assetName}`, totalBytes)
    const hash = createHash('sha256')
    let received = 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        guard.touch()
        received += chunk.length
        if (received > maxBytes) {
          done(
            new PandaError(
              'GITHUB_ERROR',
              `Download of ${options.assetName} exceeded its size limit.`,
            ),
          )
          return
        }
        hash.update(chunk)
        progress.update(received)
        done(null, chunk)
      },
    })

    await pipeline(
      Readable.fromWeb(response.body as unknown as NodeReadableStream),
      meter,
      createWriteStream(destination, { flags: 'wx' }),
      { signal: guard.signal },
    )
    progress.finish()
    return hash.digest('hex')
  } catch (error) {
    throw toDownloadError(guard, error)
  } finally {
    guard.dispose()
  }
}

async function resolveExecutableMode(executablePath: string): Promise<number> {
  try {
    const info = await stat(executablePath)
    return (info.mode & 0o777) | 0o100
  } catch {
    return 0o755
  }
}

async function decompressFile(
  source: string,
  destination: string,
  mode: number,
  assetName: string,
  maxDecompressedBytes: number,
): Promise<void> {
  let written = 0
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      written += chunk.length
      if (written > maxDecompressedBytes) {
        done(new PandaError('SYSTEM_ERROR', `Unpacked ${assetName} exceeded the size limit.`))
        return
      }
      done(null, chunk)
    },
  })

  try {
    await pipeline(
      createReadStream(source),
      createGunzip(),
      limiter,
      createWriteStream(destination, { flags: 'wx', mode }),
    )
    // Apply the exact mode after creation so a restrictive umask cannot strip execute bits.
    await chmod(destination, mode)
  } catch (error) {
    if (error instanceof PandaError) throw error
    throw new PandaError('SYSTEM_ERROR', `Could not unpack ${assetName}: ${errorMessage(error)}`, {
      cause: error,
    })
  }
}

async function verifyStagedBinary(
  stagedPath: string,
  expectedVersion: string,
  runExec: typeof exec,
): Promise<void> {
  const check = await runExec(stagedPath, ['--version'], { timeoutMs: VERSION_CHECK_TIMEOUT_MS })
  const reported = check.stdout.trim()
  if (check.code !== 0 || reported !== expectedVersion) {
    const detail = reported || check.stderr.trim() || `exit code ${check.code}`
    throw new PandaError(
      'SYSTEM_ERROR',
      `Downloaded binary reported version "${detail}", expected "${expectedVersion}".`,
    )
  }
}

async function readOnDiskBinaryVersion(
  executablePath: string,
  runExec: typeof exec,
): Promise<string | undefined> {
  const check = await runExec(executablePath, ['--version'], {
    timeoutMs: VERSION_CHECK_TIMEOUT_MS,
  })
  if (check.code !== 0) return undefined
  const version = check.stdout.trim()
  return parseSemver(version) === undefined ? undefined : version
}

async function withUpdateLock<T>(
  lockPath: string,
  targetPath: string,
  timeoutMs: number,
  action: (verifyOwnership: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const ownerToken = randomBytes(16).toString('hex')
  await acquireUpdateLock(lockPath, targetPath, ownerToken, timeoutMs)
  const verifyOwnership = async (): Promise<void> => {
    if (!(await hasLockOwnership(lockPath, ownerToken))) {
      throw new PandaError(
        'SYSTEM_ERROR',
        `Lost update lock for ${targetPath} before committing.`,
        { hint: 'Run `panda upgrade` again.' },
      )
    }
  }
  try {
    return await action(verifyOwnership)
  } finally {
    await releaseLockFile(lockPath, ownerToken)
  }
}

async function tryCreateLockFile(lockPath: string, ownerToken: string): Promise<boolean> {
  const initPath = `${lockPath}.init-${process.pid}-${randomBytes(6).toString('hex')}`
  const payload = JSON.stringify({ pid: process.pid, token: ownerToken, createdAt: Date.now() })
  try {
    // Write complete JSON to a private file and link(2) it so lockPath is never visible empty.
    await writeFile(initPath, payload, { flag: 'wx' })
    await link(initPath, lockPath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  } finally {
    await rm(initPath, { force: true }).catch(() => {})
  }
}

async function acquireUpdateLock(
  lockPath: string,
  targetPath: string,
  ownerToken: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let delayMs = 25

  while (!(await tryCreateLockFile(lockPath, ownerToken))) {
    const stale = await inspectStaleLock(lockPath)
    if (stale !== undefined && (await reclaimStaleLock(lockPath, stale))) {
      if (Date.now() < deadline) continue
    }
    if (Date.now() >= deadline) {
      throw new PandaError(
        'SYSTEM_ERROR',
        `Timed out waiting for another Pandabrew update writing ${targetPath}.`,
        {
          hint: `Wait a moment and run \`panda upgrade\` again, or remove ${lockPath} if no update is running.`,
        },
      )
    }
    await sleep(Math.min(delayMs, Math.max(1, deadline - Date.now())))
    delayMs = Math.min(delayMs * 2, 200)
  }
}

async function reclaimStaleLock(
  lockPath: string,
  observed: { dev: number; ino: number },
): Promise<boolean> {
  const reclaimPath = `${lockPath}.reclaim`
  const reclaimToken = randomBytes(16).toString('hex')
  let acquired = await tryCreateLockFile(reclaimPath, reclaimToken)
  if (!acquired) {
    const staleReclaim = await inspectStaleReclaimLock(reclaimPath)
    if (staleReclaim !== undefined) {
      // Only remove the reclaim lock if its inode still matches what we inspected.
      const current = await readFileIdentity(reclaimPath)
      if (current?.dev === staleReclaim.dev && current.ino === staleReclaim.ino) {
        await rm(reclaimPath, { force: true }).catch(() => {})
      }
      acquired = await tryCreateLockFile(reclaimPath, reclaimToken)
    }
  }
  if (!acquired) return false

  try {
    // Re-verify both staleness and inode inside the reclaim lock so a fresh lock is never removed.
    const currentStale = await inspectStaleLock(lockPath)
    if (
      currentStale === undefined ||
      currentStale.dev !== observed.dev ||
      currentStale.ino !== observed.ino
    ) {
      return false
    }
    await rm(lockPath, { force: true }).catch(() => {})
    return true
  } finally {
    await releaseLockFile(reclaimPath, reclaimToken)
  }
}

async function inspectStaleReclaimLock(
  reclaimPath: string,
): Promise<{ dev: number; ino: number } | undefined> {
  return inspectStaleLock(reclaimPath)
}

function isLockExpired(createdAt: number, nowMs = Date.now()): boolean {
  const bootMs = nowMs - os.uptime() * 1000
  // Reclaim locks created before the last reboot (PID reuse) or past the hard lock lifetime.
  return createdAt < bootMs - 5_000 || nowMs - createdAt > LOCK_MAX_AGE_MS
}

async function inspectStaleLock(
  lockPath: string,
): Promise<{ dev: number; ino: number } | undefined> {
  const stats = await stat(lockPath).catch(() => undefined)
  if (stats === undefined) return undefined
  const identity = { dev: stats.dev, ino: stats.ino }

  const ageMs = Date.now() - stats.mtimeMs
  let raw: string
  try {
    raw = await readFile(lockPath, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // Never steal a lock we lack permission to inspect; another user's live updater may own it.
    if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') return undefined
    return ageMs > LOCK_UNREADABLE_GRACE_MS ? identity : undefined
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch {
    return ageMs > LOCK_UNREADABLE_GRACE_MS ? identity : undefined
  }

  const parsed = UpdateLockSchema.safeParse(parsedJson)
  if (!parsed.success) return ageMs > LOCK_UNREADABLE_GRACE_MS ? identity : undefined
  if (isLockExpired(parsed.data.createdAt)) return identity
  // Never steal a lock while its owning PID is still alive.
  return isProcessAlive(parsed.data.pid) ? undefined : identity
}

async function hasLockOwnership(lockPath: string, ownerToken: string): Promise<boolean> {
  const raw = await readFile(lockPath, 'utf8').catch(() => undefined)
  if (raw === undefined) return false
  try {
    const parsed = UpdateLockSchema.safeParse(JSON.parse(raw))
    return parsed.success && parsed.data.token === ownerToken
  } catch {
    return false
  }
}

async function releaseLockFile(lockPath: string, ownerToken: string): Promise<void> {
  if (!(await hasLockOwnership(lockPath, ownerToken))) return
  await rm(lockPath, { force: true }).catch(() => {})
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function packageManagerLockPath(globalRoot: string, locksDir?: string): Promise<string> {
  if (locksDir !== undefined && locksDir !== '') {
    await mkdir(locksDir, { recursive: true })
    const hash = createHash('sha256').update(path.resolve(globalRoot)).digest('hex').slice(0, 16)
    return path.join(locksDir, `self-update-${hash}.lock`)
  }
  const parentDir = path.dirname(path.resolve(globalRoot))
  // Prefer a lock sibling to the global root so all updaters targeting that install share one lock regardless of PANDABREW_HOME.
  const parentWritable = await access(parentDir, fsConstants.W_OK)
    .then(() => true)
    .catch(() => false)
  if (parentWritable) {
    return path.join(parentDir, '.pandabrew-self-update.lock')
  }
  // The default folder even when PANDABREW_HOME is set: every updater has to find the same lock.
  const fallbackDir = path.join(resolvePaths({}).home, 'locks')
  await mkdir(fallbackDir, { recursive: true })
  const hash = createHash('sha256').update(path.resolve(globalRoot)).digest('hex').slice(0, 16)
  return path.join(fallbackDir, `self-update-${hash}.lock`)
}

async function resolvePackageManagerGlobalRoot(
  manager: PackageManager,
  env: Record<string, string | undefined> | undefined,
  runExec: typeof exec,
): Promise<string> {
  if (manager === 'bun') {
    const bunInstall = env?.BUN_INSTALL?.trim() || path.join(os.homedir(), '.bun')
    return safeRealpath(path.join(bunInstall, 'install', 'global', 'node_modules'))
  }
  // Run in homedir so a project-local .npmrc in cwd never overrides the global prefix.
  const result = await runExec(manager, ['root', '-g'], {
    cwd: os.homedir(),
    timeoutMs: VERSION_CHECK_TIMEOUT_MS,
  })
  const root = result.stdout.trim()
  if (result.code !== 0 || root === '') {
    const detail = result.stderr.trim() || root || `exit code ${result.code}`
    throw new PandaError(
      'SYSTEM_ERROR',
      `Could not determine the ${manager} global folder: ${detail}`,
      { hint: `Check that \`${manager} root -g\` works and try again.` },
    )
  }
  return safeRealpath(root)
}

function matchesGlobalPackageRoot(
  packageJsonPath: string,
  globalRoot: string,
  packageName: string,
): boolean {
  const expectedPackageDir = path.join(globalRoot, packageName)
  const expectedPackageJson = path.join(expectedPackageDir, 'package.json')
  if (safeRealpath(packageJsonPath) === safeRealpath(expectedPackageJson)) return true
  return (
    path.basename(packageJsonPath) === 'package.json' &&
    safeRealpath(path.dirname(packageJsonPath)) === safeRealpath(expectedPackageDir)
  )
}

async function readOnDiskPackageVersion(
  packageJsonPath: string,
  expectedPackageName: string,
): Promise<string | undefined> {
  const raw = await readFile(packageJsonPath, 'utf8').catch(() => undefined)
  if (raw === undefined) return undefined
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return undefined
  }
  const parsed = PackageManifestSchema.safeParse(json)
  if (!parsed.success || parsed.data.name !== expectedPackageName) return undefined
  return parsed.data.version
}

async function verifyInstalledPackageVersion(
  packageJsonPath: string,
  expectedPackageName: string,
  expectedVersion: string,
  commandLine: string,
): Promise<string> {
  const hint = `Run \`${commandLine}\` yourself and check which \`panda\` is on your PATH.`
  let raw: string
  try {
    raw = await readFile(packageJsonPath, 'utf8')
  } catch (error) {
    throw new PandaError(
      'SYSTEM_ERROR',
      `${commandLine} finished, but could not verify ${packageJsonPath}.`,
      { hint, cause: error },
    )
  }

  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch (error) {
    throw new PandaError(
      'SYSTEM_ERROR',
      `${commandLine} finished, but ${packageJsonPath} is not valid JSON.`,
      { hint, cause: error },
    )
  }

  const parsed = PackageManifestSchema.safeParse(json)
  if (!parsed.success || parsed.data.name !== expectedPackageName) {
    throw new PandaError(
      'SYSTEM_ERROR',
      `${commandLine} finished, but ${packageJsonPath} is not a valid ${expectedPackageName} manifest.`,
      { hint, cause: parsed.success ? undefined : parsed.error },
    )
  }

  const installedVersion = parsed.data.version
  if (installedVersion !== expectedVersion && !isNewerVersion(installedVersion, expectedVersion)) {
    throw new PandaError(
      'SYSTEM_ERROR',
      `${commandLine} finished, but this installation is still on ${installedVersion} (expected ${expectedVersion}).`,
      { hint },
    )
  }

  return installedVersion
}

async function resolveNpmRegistryUrl(
  context: SelfUpdateContext,
  manager: PackageManager,
  runExec: typeof exec,
): Promise<string> {
  const configured =
    context.npmRegistryUrl?.trim() ||
    context.env?.PANDABREW_NPM_REGISTRY_URL?.trim() ||
    context.env?.npm_config_registry?.trim()
  if (configured !== undefined && configured !== '') {
    return configured.replace(/\/+$/, '')
  }

  if (manager === 'npm' || manager === 'pnpm') {
    // Run in homedir so a project-local .npmrc in cwd never overrides the global installation's registry.
    const result = await runExec(manager, ['config', 'get', 'registry'], {
      cwd: os.homedir(),
      timeoutMs: VERSION_CHECK_TIMEOUT_MS,
    })
    const fromConfig = result.stdout.trim()
    if (result.code !== 0 || !/^https?:\/\//i.test(fromConfig)) {
      const rawDetail = result.stderr.trim() || fromConfig || `exit code ${result.code}`
      const detail = sanitizeTextUrls(rawDetail)
      throw new PandaError(
        'SYSTEM_ERROR',
        `Could not determine the ${manager} registry: ${detail}`,
        { hint: `Check \`${manager} config get registry\` or set PANDABREW_NPM_REGISTRY_URL.` },
      )
    }
    return fromConfig.replace(/\/+$/, '')
  }

  if (manager === 'bun') {
    const fromBunEnv = context.env?.BUN_CONFIG_REGISTRY?.trim()
    if (fromBunEnv !== undefined && fromBunEnv !== '') {
      return fromBunEnv.replace(/\/+$/, '')
    }
    const fromBunfig = await readBunfigRegistry(path.join(os.homedir(), '.bunfig.toml'))
    if (fromBunfig !== undefined) return fromBunfig.replace(/\/+$/, '')
  }

  return DEFAULT_NPM_REGISTRY_URL
}

function bunfigRegistryKey(section: string): string {
  if (section === 'install') return 'registry'
  if (section === 'install.registry') return 'url'
  return ''
}

async function readBunfigRegistry(bunfigPath: string): Promise<string | undefined> {
  const content = await readFile(bunfigPath, 'utf8').catch(() => undefined)
  if (content === undefined) return undefined
  let section = ''
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (line === '') continue
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line)
    if (sectionMatch?.[1] !== undefined) {
      section = sectionMatch[1].trim()
      continue
    }
    const key = bunfigRegistryKey(section)
    if (key === '') continue
    const valueMatch = new RegExp(`^${key}\\s*=\\s*["']([^"']+)["']`).exec(line)
    const candidate = valueMatch?.[1]?.trim()
    if (candidate !== undefined && /^https?:\/\//i.test(candidate)) return candidate
  }
  return undefined
}

async function fetchNpmLatest(
  npmBase: string,
  packageName: string,
  userAgent: string,
  maxMetadataBytes: number,
  manager: PackageManager,
  runExec: typeof exec,
): Promise<string> {
  const url = `${npmBase}/${encodeURIComponent(packageName)}`
  const response = await fetchWithSafeRedirects(url, {
    headers: {
      accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8',
      'user-agent': userAgent,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    label: 'The npm registry URL',
    target: 'the npm registry',
    code: 'SYSTEM_ERROR',
  })

  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    // Authenticated private mirrors reject unauthenticated fetch; fall back to the manager's own view command.
    if (
      (response.status === 401 || response.status === 403) &&
      (manager === 'npm' || manager === 'pnpm')
    ) {
      const viewed = await runExec(
        manager,
        ['view', packageName, 'dist-tags.latest', `--registry=${npmBase}`],
        { cwd: os.homedir(), timeoutMs: REQUEST_TIMEOUT_MS },
      )
      const version = viewed.stdout.trim()
      if (viewed.code === 0 && parseSemver(version) !== undefined) return version
    }
    throw new PandaError(
      'SYSTEM_ERROR',
      `The npm registry returned ${response.status} for ${packageName}.`,
      { hint: 'Check the network connection and try again.' },
    )
  }

  const text = await readLimitedText(
    response,
    maxMetadataBytes,
    `The npm registry metadata for ${packageName}`,
    'SYSTEM_ERROR',
  )
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch (error) {
    throw new PandaError(
      'SYSTEM_ERROR',
      `The npm registry returned invalid metadata for ${packageName}.`,
      { cause: error },
    )
  }
  const parsed = NpmPackageSchema.safeParse(body)
  if (!parsed.success) {
    throw new PandaError(
      'SYSTEM_ERROR',
      `The npm registry returned invalid metadata for ${packageName}.`,
      { cause: parsed.error },
    )
  }
  return parsed.data['dist-tags'].latest
}

function unreachableError(code: PandaErrorCode, target: string, error: unknown): PandaError {
  const rawCause =
    error instanceof Error && error.cause !== undefined
      ? errorMessage(error.cause)
      : errorMessage(error)
  const cause = sanitizeTextUrls(rawCause)
  return new PandaError(code, `Could not reach ${target}: ${cause}`, {
    hint: 'Check the network connection and try again.',
    cause: error,
  })
}

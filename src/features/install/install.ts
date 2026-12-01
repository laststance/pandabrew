import { mkdir, mkdtemp, rename, rm, symlink } from 'node:fs/promises'
import path from 'node:path'

import { PandaError } from '../../core/errors.ts'
import { isLinkTo, movePath, pathExists } from '../../core/fs.ts'
import type { PandaPaths } from '../../core/paths.ts'
import { requireConsent } from '../../core/prompter.ts'
import type { Prompter } from '../../core/prompter.ts'
import type { Reporter } from '../../core/reporter.ts'
import { extractArchive } from '../artifact/archive.ts'
import { assertPackageName, formatVersion, selectArtifact } from '../registry/manifest.ts'
import type { Artifact, HostArch, PackageSpec } from '../registry/manifest.ts'
import type { Registry } from '../registry/registry.ts'
import type { Receipt, ReceiptStore } from './receipts.ts'
import type { MacSystem } from './system.ts'

/** Everything install, upgrade and uninstall need from the outside. */
export type InstallContext = {
  paths: PandaPaths
  registry: Registry
  receipts: ReceiptStore
  system: MacSystem
  reporter: Reporter
  /** `undefined` when nobody can answer a question; then `--force` is required instead. */
  prompter: Prompter | undefined
  /** This Mac's architecture. */
  host: HostArch
  /** Read for `PATH`, to warn when a Bin would not be found. */
  env: Record<string, string | undefined>
  now: () => Date
}

/** Options shared by install, upgrade and uninstall. */
export type ForceOption = {
  /** Replace files Pandabrew did not install and quit running Apps without asking. */
  force: boolean
}

/** What happened to one Package during install or upgrade. */
export type InstallOutcome = {
  name: string
  version: string
  revision: number
  status: 'installed' | 'upgraded' | 'reinstalled' | 'already-installed'
  /** The version that was installed before, written as `1.0.0_2`. */
  previous: string | undefined
  /** Paths of the Apps now in place. */
  apps: string[]
  /** Paths of the links to the Bins now in place. */
  bins: string[]
  /** Things the user should know, such as a Bin folder missing from `PATH`. */
  warnings: string[]
}

/** A Package that upgrade or outdated could not check. */
export type SkippedPackage = {
  name: string
  reason: string
}

/** The result of `panda upgrade`. */
export type UpgradeOutcome = {
  upgraded: InstallOutcome[]
  /** Packages that already have the latest Artifact. */
  current: string[]
  skipped: SkippedPackage[]
}

/** An installed Package for which the Registry has a newer Artifact. */
export type OutdatedPackage = {
  name: string
  /** Installed version, written as `1.0.0_2`. */
  installed: string
  /** Latest version in the Registry, written the same way. */
  latest: string
}

/** The result of `panda uninstall` for one Package. */
export type UninstallOutcome = {
  name: string
  version: string
  revision: number
  /** Paths that were moved to the Trash or removed. */
  removed: string[]
}

/**
 * Installs one Package from the Registry.
 *
 * Reads the Manifest, picks the Artifact (the latest that runs on this Mac unless a
 * Version is given), and puts its Apps and Bins in place. A Package that is already
 * installed at that exact Artifact is left alone unless `force` is set or its files are gone.
 *
 * @param context - Registry, Receipts, system access and reporting.
 * @param spec - The Package, with an optional Version and Revision.
 * @param options - `force` reinstalls, replaces unmanaged files and quits running Apps without asking.
 * @returns What was done.
 * @throws PandaError `PACKAGE_NOT_FOUND`, `VERSION_NOT_FOUND`, `ARCH_MISMATCH`, `CONFLICT`, `NEEDS_FORCE` or `CANCELLED`.
 *
 * @example
 * ```ts
 * await installPackage(context, parsePackageSpec('rnote@1.0.0'), { force: false })
 * ```
 */
export async function installPackage(
  context: InstallContext,
  spec: PackageSpec,
  options: ForceOption,
): Promise<InstallOutcome> {
  const manifest = await context.registry.readManifest(spec.name)
  if (manifest === undefined) {
    throw new PandaError(
      'PACKAGE_NOT_FOUND',
      `${context.registry.repo} has no Package "${spec.name}".`,
      {
        hint: 'See what it has with `panda search`.',
      },
    )
  }
  const artifact = selectArtifact(manifest, spec, context.host)
  const receipt = await context.receipts.read(spec.name)
  const same = receipt !== undefined && isSameArtifact(receipt, artifact)

  if (same && !options.force && (await isIntact(receipt))) {
    const shown = formatVersion(artifact.version, artifact.revision)
    context.reporter.note(`${spec.name} ${shown} is already installed`)
    return {
      name: spec.name,
      version: artifact.version,
      revision: artifact.revision,
      status: 'already-installed',
      previous: undefined,
      apps: receipt.apps.map((app) => app.path),
      bins: receipt.bins.map((bin) => bin.path),
      warnings: [],
    }
  }
  const status = receipt === undefined ? 'installed' : same ? 'reinstalled' : 'upgraded'
  return placeArtifact(context, spec.name, artifact, receipt, options, status)
}

/**
 * Brings installed Packages to the latest Artifact in the Registry.
 *
 * "Latest" is whatever was published last, so this also follows a Package back to
 * an older Version when its author published that again.
 *
 * @param context - Registry, Receipts, system access and reporting.
 * @param names - Packages to upgrade; all installed Packages when empty.
 * @param options - `force` quits running Apps without asking.
 * @returns The upgraded Packages, those already current, and those that could not be checked.
 * @throws PandaError `NOT_INSTALLED` when a named Package is not installed.
 */
export async function upgradePackages(
  context: InstallContext,
  names: string[],
  options: ForceOption,
): Promise<UpgradeOutcome> {
  const receipts = await selectReceipts(context, names)
  const checks = await checkForUpdates(context, receipts)

  const outcome: UpgradeOutcome = { upgraded: [], current: [], skipped: [] }
  for (const check of checks) {
    if (check.skipped !== undefined)
      outcome.skipped.push({ name: check.receipt.name, reason: check.skipped })
    else if (check.latest === undefined) outcome.current.push(check.receipt.name)
    else {
      outcome.upgraded.push(
        await placeArtifact(
          context,
          check.receipt.name,
          check.latest,
          check.receipt,
          options,
          'upgraded',
        ),
      )
    }
  }
  return outcome
}

/**
 * Lists the installed Packages for which the Registry has a different latest Artifact.
 *
 * @param context - Registry and Receipts.
 * @returns The outdated Packages and those that could not be checked.
 */
export async function findOutdated(
  context: Pick<InstallContext, 'registry' | 'receipts' | 'host'>,
): Promise<{ outdated: OutdatedPackage[]; skipped: SkippedPackage[] }> {
  const checks = await checkForUpdates(context, await context.receipts.list())
  const outdated: OutdatedPackage[] = []
  const skipped: SkippedPackage[] = []
  for (const check of checks) {
    if (check.skipped !== undefined)
      skipped.push({ name: check.receipt.name, reason: check.skipped })
    else if (check.latest !== undefined) {
      outdated.push({
        name: check.receipt.name,
        installed: formatVersion(check.receipt.version, check.receipt.revision),
        latest: formatVersion(check.latest.version, check.latest.revision),
      })
    }
  }
  return { outdated, skipped }
}

/**
 * Removes an installed Package from this Mac.
 *
 * Apps go to the Trash, the links of Bins and their files are removed, and the
 * Receipt is deleted. The user's data under `~/Library` is never touched.
 *
 * @param context - Receipts, system access and reporting.
 * @param name - Package name.
 * @param options - `force` quits a running App without asking.
 * @returns The paths that were removed.
 * @throws PandaError `NOT_INSTALLED` when Pandabrew has no Receipt for the Package.
 */
export async function uninstallPackage(
  context: Pick<InstallContext, 'paths' | 'receipts' | 'system' | 'reporter' | 'prompter'>,
  name: string,
  options: ForceOption,
): Promise<UninstallOutcome> {
  const receipt = await context.receipts.read(assertPackageName(name))
  if (receipt === undefined) throw notInstalled(name)
  const shown = formatVersion(receipt.version, receipt.revision)
  context.reporter.step(`Uninstalling ${name} ${shown}`)

  // Ask every question before anything is removed.
  const running = new Map<string, number[]>()
  for (const app of receipt.apps) {
    const pids = (await pathExists(app.path)) ? await context.system.runningPids(app.path) : []
    if (pids.length === 0) continue
    await requireConsent(context.prompter, options.force, {
      question: `${app.name} is running. Quit it to uninstall?`,
      refusal: `${app.name} is running.`,
    })
    running.set(app.path, pids)
  }

  const removed: string[] = []
  for (const app of receipt.apps) {
    // Already removed by hand: nothing to do.
    if (!(await pathExists(app.path))) continue
    const pids = running.get(app.path)
    if (pids !== undefined) await context.system.quitApp(app.path, pids)
    await context.system.trash(app.path)
    removed.push(app.path)
    context.reporter.done(`${app.path} moved to the Trash`)
  }
  for (const bin of receipt.bins) {
    if (await isLinkTo(bin.path, bin.target)) {
      await rm(bin.path, { force: true })
      removed.push(bin.path)
      context.reporter.done(`${bin.path} removed`)
    } else if (await pathExists(bin.path)) {
      // Someone replaced the link: it is theirs now.
      context.reporter.warn(`${bin.path} is no longer Pandabrew's link; it was left in place`)
    }
  }
  await rm(path.join(context.paths.packagesDir, name), { recursive: true, force: true })
  await context.receipts.remove(name)

  context.reporter.success(`${name} ${shown} uninstalled`)
  return { name, version: receipt.version, revision: receipt.revision, removed }
}

/** One installed Package compared with the Registry. */
type UpdateCheck = {
  receipt: Receipt
  /** The Artifact to move to; `undefined` when the installed one is the latest. */
  latest?: Artifact
  /** Why the Package could not be checked. */
  skipped?: string
}

/** Reads the Receipts of the named Packages, or all of them. */
async function selectReceipts(
  context: Pick<InstallContext, 'receipts'>,
  names: string[],
): Promise<Receipt[]> {
  if (names.length === 0) return context.receipts.list()
  return Promise.all(
    names.map(async (name) => {
      const receipt = await context.receipts.read(assertPackageName(name))
      if (receipt === undefined) throw notInstalled(name)
      return receipt
    }),
  )
}

/** Compares each installed Package with the latest Artifact that runs on this Mac. */
async function checkForUpdates(
  context: Pick<InstallContext, 'registry' | 'host'>,
  receipts: Receipt[],
): Promise<UpdateCheck[]> {
  return Promise.all(
    receipts.map(async (receipt): Promise<UpdateCheck> => {
      const manifest = await context.registry.readManifest(receipt.name)
      if (manifest === undefined)
        return { receipt, skipped: `no longer in ${context.registry.repo}` }
      try {
        const latest = selectArtifact(manifest, {}, context.host)
        return isSameArtifact(receipt, latest) ? { receipt } : { receipt, latest }
      } catch (error) {
        // Every Artifact is for the other architecture: nothing to move to on this Mac.
        if (error instanceof PandaError && error.code === 'ARCH_MISMATCH')
          return { receipt, skipped: error.message }
        throw error
      }
    }),
  )
}

/**
 * Downloads an Artifact and puts its Apps and Bins in place, replacing what the Package had before.
 *
 * The order protects the user's files: every question is asked before the download, the
 * archive is verified and unpacked beside the destination, the current App stays within
 * reach until the new one is in place and then goes to the Trash, and the Receipt is
 * written only when everything is where it belongs.
 */
async function placeArtifact(
  context: InstallContext,
  name: string,
  artifact: Artifact,
  receipt: Receipt | undefined,
  options: ForceOption,
  status: InstallOutcome['status'],
): Promise<InstallOutcome> {
  const { paths, system, reporter } = context
  const shown = formatVersion(artifact.version, artifact.revision)
  const previous =
    receipt === undefined ? undefined : formatVersion(receipt.version, receipt.revision)
  const apps = artifact.apps.map((app) => ({ name: app, path: path.join(paths.appDir, app) }))
  const bins = artifact.bins.map((bin) => ({
    name: bin,
    path: path.join(paths.binDir, bin),
    target: path.join(paths.packagesDir, name, shown, 'bin', bin),
  }))
  reporter.step(
    status === 'upgraded'
      ? `Upgrading ${name} ${previous} → ${shown}`
      : `Installing ${name} ${shown}`,
  )

  // Ask every question before the download starts.
  const others = (await context.receipts.list()).filter((other) => other.name !== name)
  const mayQuit = new Set<string>()
  for (const app of apps) {
    const owner = others.find((other) =>
      other.apps.some((installed) => installed.path === app.path),
    )
    if (owner !== undefined) throw ownedByOther(app.path, owner.name)
    if (!(await pathExists(app.path))) continue
    if (!(receipt?.apps.some((installed) => installed.path === app.path) ?? false)) {
      await requireConsent(context.prompter, options.force, {
        question: `${app.path} was not installed by Pandabrew. Replace it? The current one moves to the Trash.`,
        refusal: `${app.path} already exists and was not installed by Pandabrew.`,
      })
    }
    if ((await system.runningPids(app.path)).length > 0) {
      await requireConsent(context.prompter, options.force, quitQuestion(app.name))
      mayQuit.add(app.path)
    }
  }
  for (const bin of bins) {
    const owner = others.find((other) =>
      other.bins.some((installed) => installed.path === bin.path),
    )
    if (owner !== undefined) throw ownedByOther(bin.path, owner.name)
    if (!(await pathExists(bin.path))) continue
    if (!(receipt?.bins.some((installed) => installed.path === bin.path) ?? false)) {
      await requireConsent(context.prompter, options.force, {
        question: `${bin.path} was not installed by Pandabrew. Replace it? The current one moves to the Trash.`,
        refusal: `${bin.path} already exists and was not installed by Pandabrew.`,
      })
    }
  }

  await mkdir(paths.tmpDir, { recursive: true })
  const work = await mkdtemp(path.join(paths.tmpDir, 'install-'))
  const relaunch: string[] = []
  try {
    const archive = path.join(work, artifact.asset.name)
    const download = reporter.progress(`Downloaded ${artifact.asset.name}`, artifact.asset.size)
    await context.registry.downloadArtifact(artifact, archive, (received) =>
      download.update(received),
    )
    download.finish()

    const staged = path.join(work, 'staged')
    const unpacked = await extractArchive(archive, staged)
    await rm(archive, { force: true })
    const missing = [...artifact.apps, ...artifact.bins].filter(
      (entry) => !unpacked.includes(entry),
    )
    if (missing.length > 0) {
      throw new PandaError(
        'SYSTEM_ERROR',
        `The archive of ${name} ${shown} does not hold ${missing.join(', ')}.`,
        {
          hint: 'Publish the Package again.',
        },
      )
    }
    await system.stripQuarantine(staged)

    for (const app of apps) {
      const stagedApp = path.join(staged, app.name)
      if (await pathExists(app.path)) {
        const pids = await system.runningPids(app.path)
        if (pids.length > 0) {
          // It was started while the download ran: ask now.
          if (!mayQuit.has(app.path))
            await requireConsent(context.prompter, options.force, quitQuestion(app.name))
          await system.quitApp(app.path, pids)
          relaunch.push(app.path)
        }
        // Keep the current App within reach until the new one is in place.
        const aside = path.join(work, 'replaced', app.name)
        await mkdir(path.dirname(aside), { recursive: true })
        await movePath(app.path, aside)
        try {
          await movePath(stagedApp, app.path)
        } catch (error) {
          // Put the old App back; if even that fails, at least leave it in the Trash.
          await movePath(aside, app.path).catch(() => system.trash(aside).catch(() => {}))
          throw error
        }
        await system.trash(aside)
      } else {
        await mkdir(paths.appDir, { recursive: true })
        await movePath(stagedApp, app.path)
      }
      reporter.done(app.path)
    }

    for (const bin of bins) {
      await mkdir(path.dirname(bin.target), { recursive: true })
      await rm(bin.target, { force: true })
      await movePath(path.join(staged, bin.name), bin.target)
      await mkdir(paths.binDir, { recursive: true })
      // A file that is not our link was agreed to be replaced: keep it recoverable.
      const ours = receipt?.bins.some((installed) => installed.path === bin.path) ?? false
      if (!ours && (await pathExists(bin.path))) await system.trash(bin.path)
      // Create the link beside its final place and rename it: the command never disappears.
      const temporary = `${bin.path}.pandabrew-${process.pid}`
      await rm(temporary, { force: true })
      await symlink(bin.target, temporary)
      await rename(temporary, bin.path)
      reporter.done(bin.path)
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }

  await context.receipts.write({
    schemaVersion: 1,
    name,
    version: artifact.version,
    revision: artifact.revision,
    arch: artifact.arch,
    digest: artifact.digest,
    registry: context.registry.repo,
    installedAt: context.now().toISOString(),
    apps,
    bins,
  })

  // What the previous Artifact had and this one does not.
  if (receipt !== undefined) {
    for (const old of receipt.apps) {
      const kept = apps.some((app) => app.path === old.path)
      if (!kept && (await pathExists(old.path))) await system.trash(old.path)
    }
    for (const old of receipt.bins) {
      const kept = bins.some((bin) => bin.path === old.path)
      if (!kept && (await isLinkTo(old.path, old.target))) await rm(old.path, { force: true })
    }
    if (previous !== shown)
      await rm(path.join(paths.packagesDir, name, previous ?? ''), { recursive: true, force: true })
  }

  for (const appPath of relaunch) await system.launchApp(appPath)

  const warnings: string[] = []
  const onPath = (context.env.PATH ?? '').split(':').includes(paths.binDir)
  if (bins.length > 0 && !onPath) {
    const warning = `${paths.binDir} is not on your PATH; add it to run ${bins.map((bin) => bin.name).join(', ')}`
    warnings.push(warning)
    reporter.warn(warning)
  }
  reporter.success(
    status === 'upgraded' ? `${name} upgraded to ${shown}` : `${name} ${shown} installed`,
  )

  return {
    name,
    version: artifact.version,
    revision: artifact.revision,
    status,
    previous,
    apps: apps.map((app) => app.path),
    bins: bins.map((bin) => bin.path),
    warnings,
  }
}

function isSameArtifact(receipt: Receipt, artifact: Artifact): boolean {
  return receipt.version === artifact.version && receipt.revision === artifact.revision
}

/** Tells whether everything a Receipt names is still where it was put. */
async function isIntact(receipt: Receipt): Promise<boolean> {
  const present = await Promise.all([
    ...receipt.apps.map((app) => pathExists(app.path)),
    ...receipt.bins.map((bin) => isLinkTo(bin.path, bin.target)),
  ])
  return present.every(Boolean)
}

function quitQuestion(appName: string): { question: string; refusal: string } {
  return {
    question: `${appName} is running. Quit it to continue? It is opened again afterwards.`,
    refusal: `${appName} is running.`,
  }
}

function ownedByOther(target: string, owner: string): PandaError {
  return new PandaError('CONFLICT', `${target} belongs to the Package "${owner}".`, {
    hint: `Uninstall it first with \`panda uninstall ${owner}\`.`,
  })
}

function notInstalled(name: string): PandaError {
  return new PandaError('NOT_INSTALLED', `${name} is not installed.`, {
    hint: 'See what is installed with `panda list`.',
  })
}

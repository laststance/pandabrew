import { mkdir, mkdtemp, readlink, rename, rm, symlink } from 'node:fs/promises'
import path from 'node:path'

import { PandaError } from '../../core/errors.ts'
import type { PandaErrorCode } from '../../core/errors.ts'
import { isLinkTo, movePath, pathExists, removeStaleWork, samePlace } from '../../core/fs.ts'
import type { PandaPaths } from '../../core/paths.ts'
import { requireConsent } from '../../core/prompter.ts'
import type { Prompter } from '../../core/prompter.ts'
import type { Reporter } from '../../core/reporter.ts'
import { extractArchive } from '../artifact/archive.ts'
import {
  artifactRef,
  assertPackageName,
  formatVersion,
  selectArtifact,
} from '../registry/manifest.ts'
import type { Artifact, ArtifactRef, HostArch, PackageSpec } from '../registry/manifest.ts'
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
type ForceOption = {
  /** Replace files Pandabrew did not install and quit running Apps without asking. */
  force: boolean
}

/** What happened to one Package during install or upgrade. */
export type InstallOutcome = ArtifactRef & {
  name: string
  status: 'installed' | 'upgraded' | 'reinstalled' | 'already-installed'
  /** The Artifact that was installed before, if the Package was installed. */
  previous: ArtifactRef | undefined
  /** Paths of the Apps now in place. */
  apps: string[]
  /** Paths of the links to the Bins now in place. */
  bins: string[]
  /** Things the user should know, such as a Bin folder missing from `PATH`. */
  warnings: string[]
}

/** A Package that upgrade or outdated could not check. */
type SkippedPackage = {
  name: string
  reason: string
}

/** A Package that `panda upgrade` tried to upgrade and could not. */
type FailedPackage = {
  name: string
  code: PandaErrorCode
  message: string
  hint: string | undefined
}

/** The result of `panda upgrade`. */
export type UpgradeOutcome = {
  upgraded: InstallOutcome[]
  /** Packages that already have the latest Artifact. */
  current: string[]
  skipped: SkippedPackage[]
  /** Packages whose upgrade failed; the others were still upgraded. */
  failed: FailedPackage[]
}

/** An installed Package for which the Registry has a newer Artifact. */
type OutdatedPackage = {
  name: string
  /** The Artifact that is installed. */
  installed: ArtifactRef
  /** The Artifact published last that runs on this Mac. */
  latest: ArtifactRef
}

/** The result of `panda uninstall` for one Package. */
export type UninstallOutcome = ArtifactRef & {
  name: string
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
      ...artifactRef(artifact.version, artifact.revision),
      status: 'already-installed',
      previous: undefined,
      apps: receipt.apps.map((app) => app.path),
      bins: receipt.bins.map((bin) => bin.path),
      warnings: [],
    }
  }
  // Nothing installed yet, the same Artifact again, or another one.
  let status: InstallOutcome['status'] = 'installed'
  if (receipt !== undefined) status = same ? 'reinstalled' : 'upgraded'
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
 * @param options - `force` quits running Apps without asking. `ask` lists what would be upgraded and
 *   asks before anything changes; it has no effect with `force` or when nobody can answer.
 * @returns The upgraded Packages, those already current, and those that could not be checked.
 * @throws PandaError `NOT_INSTALLED` when a named Package is not installed.
 * @throws PandaError `CANCELLED` when the user says no.
 */
export async function upgradePackages(
  context: InstallContext,
  names: string[],
  options: ForceOption & { ask?: boolean; progress?: UpgradeOutcome },
): Promise<UpgradeOutcome> {
  const receipts = await selectReceipts(context, names)
  const checks = await checkForUpdates(context, receipts)
  await confirmUpgrades(context, checks, options)

  const outcome: UpgradeOutcome = options.progress ?? {
    upgraded: [],
    current: [],
    skipped: [],
    failed: [],
  }
  for (const check of checks) {
    if (check.unreadable !== undefined) {
      // Not a skip: the user has to do something (update Pandabrew), so the command must fail.
      outcome.failed.push({
        name: check.receipt.name,
        code: check.unreadable.code,
        message: check.unreadable.message,
        hint: check.unreadable.hint,
      })
    } else if (check.skipped !== undefined)
      outcome.skipped.push({ name: check.receipt.name, reason: check.skipped })
    else if (check.latest === undefined) outcome.current.push(check.receipt.name)
    else {
      try {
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
      } catch (error) {
        // One Package that cannot be upgraded does not keep the others from it.
        // A run the user cancelled stops at once.
        if (!(error instanceof PandaError) || error.code === 'CANCELLED') throw error
        outcome.failed.push({
          name: check.receipt.name,
          code: error.code,
          message: error.message,
          hint: error.hint,
        })
      }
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
    if (check.unreadable !== undefined) {
      // The hint says what to do about it (update Pandabrew), so it stays with the reason.
      const { message, hint } = check.unreadable
      skipped.push({
        name: check.receipt.name,
        reason: hint === undefined ? message : `${message} ${hint}`,
      })
    } else if (check.skipped !== undefined)
      skipped.push({ name: check.receipt.name, reason: check.skipped })
    else if (check.latest !== undefined) {
      outdated.push({
        name: check.receipt.name,
        installed: artifactRef(check.receipt.version, check.receipt.revision),
        latest: artifactRef(check.latest.version, check.latest.revision),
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
    await requireConsent(
      context.prompter,
      options.force,
      quitQuestion(app.name, `${app.name} is running. Quit it to uninstall?`),
    )
    running.set(app.path, pids)
  }

  const removed: string[] = []
  for (const app of receipt.apps) {
    // Already removed by hand: nothing to do.
    if (!(await pathExists(app.path))) continue
    const pids = running.get(app.path)
    if (pids !== undefined) await context.system.quitApp(app.path, pids, options.force)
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
  return { name, ...artifactRef(receipt.version, receipt.revision), removed }
}

/** One installed Package compared with the Registry. */
type UpdateCheck = {
  receipt: Receipt
  /** The Artifact to move to; `undefined` when the installed one is the latest. */
  latest?: Artifact
  /** Why the Package could not be checked. */
  skipped?: string
  /** The Manifest could not be read by this version: the error to report for the Package. */
  unreadable?: PandaError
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
      let manifest: Awaited<ReturnType<Registry['readManifest']>>
      try {
        manifest = await context.registry.readManifest(receipt.name)
      } catch (error) {
        // A Manifest this version cannot read concerns that Package only.
        if (error instanceof PandaError && error.code === 'INVALID_MANIFEST')
          return { receipt, unreadable: error }
        throw error
      }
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
 * Lists what an upgrade of every Package would change and asks whether to go ahead.
 *
 * Nothing outdated means no question. Without a terminal the upgrade goes ahead, as `brew upgrade` does:
 * replacing files Pandabrew did not install and quitting running Apps still need consent of their own.
 */
async function confirmUpgrades(
  context: Pick<InstallContext, 'prompter' | 'reporter'>,
  checks: UpdateCheck[],
  options: ForceOption & { ask?: boolean },
): Promise<void> {
  if (options.ask !== true || options.force || context.prompter === undefined) return
  const planned = checks.flatMap(({ receipt, latest }) =>
    latest === undefined
      ? []
      : [
          `${receipt.name} ${formatVersion(receipt.version, receipt.revision)} → ${formatVersion(latest.version, latest.revision)}`,
        ],
  )
  if (planned.length === 0) return
  context.reporter.step('Packages to upgrade')
  for (const line of planned) context.reporter.note(line)
  if (!(await context.prompter.confirm('Upgrade them?')))
    throw new PandaError('CANCELLED', 'Cancelled: no Package was upgraded.')
}

/** Where the Apps and Bins of one Artifact go on this Mac. */
type Placement = {
  /** The Artifact's version, written as `1.0.0_2`. */
  shown: string
  apps: Receipt['apps']
  bins: Receipt['bins']
}

/** What placing the Apps of one Artifact has to remember from one App to the next. */
type Placing = {
  /** Paths of the running Apps the user agreed to quit. */
  mayQuit: Set<string>
  /** Paths of the Apps that were quit and must be opened again. */
  relaunch: string[]
  /** Things that went wrong without stopping the Install. */
  warnings: string[]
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
    receipt === undefined ? undefined : artifactRef(receipt.version, receipt.revision)
  const placement: Placement = {
    shown,
    apps: artifact.apps.map((app) => ({ name: app, path: path.join(paths.appDir, app) })),
    bins: artifact.bins.map((bin) => ({
      name: bin,
      path: path.join(paths.binDir, bin),
      target: path.join(paths.packagesDir, name, shown, 'bin', bin),
    })),
  }
  reporter.step(
    status === 'upgraded'
      ? `Upgrading ${name} ${previous?.artifact} → ${shown}`
      : `Installing ${name} ${shown}`,
  )

  const mayQuit = await askBeforePlacing(context, name, placement, receipt, options)

  await mkdir(paths.tmpDir, { recursive: true })
  await removeStaleWork(paths.tmpDir, context.now())
  const work = await mkdtemp(path.join(paths.tmpDir, 'install-'))
  const placing: Placing = { mayQuit, relaunch: [], warnings: [] }
  try {
    const staged = await fetchArtifact(context, name, artifact, work)
    for (const app of placement.apps) {
      await placeApp(context, app, path.join(staged, app.name), placing, options)
      reporter.done(app.path)
    }
    for (const bin of placement.bins) {
      await placeBin(context, bin, path.join(staged, bin.name), receipt)
      reporter.done(bin.path)
    }
  } finally {
    await rm(work, { recursive: true, force: true })
    // The promise made when asking to quit holds even when a later step failed.
    for (const appPath of placing.relaunch) {
      if (await pathExists(appPath)) await system.launchApp(appPath)
    }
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
    apps: placement.apps,
    bins: placement.bins,
  })
  if (receipt !== undefined)
    await removeLeftovers(context, name, receipt, placement, placing, options)

  const warnings = [...placing.warnings, ...pathWarnings(context, placement)]
  for (const warning of warnings) reporter.warn(warning)
  reporter.success(
    status === 'upgraded' ? `${name} upgraded to ${shown}` : `${name} ${shown} installed`,
  )

  return {
    name,
    ...artifactRef(artifact.version, artifact.revision),
    status,
    previous,
    apps: placement.apps.map((app) => app.path),
    bins: placement.bins.map((bin) => bin.path),
    warnings,
  }
}

/**
 * Asks every question an Install can raise, before the download starts.
 *
 * A file that belongs to another Package stops the Install. A file without a Receipt, or
 * a running App, needs the user's yes (or `--force`).
 *
 * @returns The paths of the running Apps the user agreed to quit.
 * @throws PandaError `CONFLICT`, `NEEDS_FORCE` or `CANCELLED`.
 */
async function askBeforePlacing(
  context: InstallContext,
  name: string,
  placement: Placement,
  receipt: Receipt | undefined,
  options: ForceOption,
): Promise<Set<string>> {
  const others = (await context.receipts.list()).filter((other) => other.name !== name)
  const mayQuit = new Set<string>()

  /**
   * Settles who owns one target; tells whether something is there to replace.
   * `ours` says that what is there was put there by this Package.
   */
  const claim = async (
    target: string,
    owns: (candidate: Receipt) => boolean,
    ours: boolean,
  ): Promise<boolean> => {
    const owner = others.find(owns)
    if (owner !== undefined) throw ownedByOther(target, owner.name)
    if (!(await pathExists(target))) return false
    // What this Package did not put there is the user's, so ask.
    if (!ours) await requireConsent(context.prompter, options.force, replaceQuestion(target))
    return true
  }

  for (const app of placement.apps) {
    const owns = (candidate: Receipt): boolean =>
      candidate.apps.some((owned) => samePlace(owned.path, app.path))
    const exists = await claim(app.path, owns, receipt !== undefined && owns(receipt))
    if (exists && (await context.system.runningPids(app.path)).length > 0) {
      await requireConsent(context.prompter, options.force, quitQuestion(app.name))
      mayQuit.add(app.path)
    }
  }
  for (const bin of placement.bins) {
    await claim(
      bin.path,
      (candidate) => candidate.bins.some((owned) => samePlace(owned.path, bin.path)),
      await isOwnLink(receipt, bin.path, path.join(context.paths.packagesDir, name)),
    )
  }
  // An App the new Artifact leaves out is removed once the Install is done: ask about it now too.
  for (const old of receipt?.apps ?? []) {
    const kept = placement.apps.some((app) => samePlace(app.path, old.path))
    if (kept || !(await pathExists(old.path))) continue
    if ((await context.system.runningPids(old.path)).length === 0) continue
    await requireConsent(
      context.prompter,
      options.force,
      quitQuestion(
        old.name,
        `${old.name} is no longer part of ${name} and is running. Quit it to remove it?`,
      ),
    )
    mayQuit.add(old.path)
  }
  return mayQuit
}

/**
 * Downloads an Artifact, verifies it and unpacks it into the work folder.
 *
 * @returns The folder that holds the unpacked Apps and Bins.
 * @throws PandaError `CHECKSUM_MISMATCH`, `GITHUB_ERROR`, or `SYSTEM_ERROR` when the archive lacks what the Manifest lists.
 */
async function fetchArtifact(
  context: InstallContext,
  name: string,
  artifact: Artifact,
  work: string,
): Promise<string> {
  const archive = path.join(work, artifact.asset.name)
  const download = context.reporter.progress(
    `Downloaded ${artifact.asset.name}`,
    artifact.asset.size,
  )
  await context.registry.downloadArtifact(artifact, archive, (received) =>
    download.update(received),
  )
  download.finish()

  const staged = path.join(work, 'staged')
  const unpacked = await extractArchive(archive, staged)
  await rm(archive, { force: true })
  const missing = [...artifact.apps, ...artifact.bins].filter((entry) => !unpacked.includes(entry))
  if (missing.length > 0) {
    const shown = formatVersion(artifact.version, artifact.revision)
    throw new PandaError(
      'SYSTEM_ERROR',
      `The archive of ${name} ${shown} does not hold ${missing.join(', ')}.`,
      {
        hint: 'Publish the Package again.',
      },
    )
  }
  await context.system.stripQuarantine(staged)
  return staged
}

/**
 * Moves one unpacked App to its place, quitting and replacing the App that is there.
 *
 * A running App that was quit is added to `placing.relaunch`, so the caller opens it again
 * whether or not the rest of the Install succeeds. The App that is replaced never passes
 * through the work folder: it waits in `paths.replacedDir` and leaves it only for the Trash.
 *
 * @throws PandaError `SYSTEM_ERROR` when the new App cannot be put in place; the message
 *   says where the current one is when it could not be put back either.
 */
async function placeApp(
  context: InstallContext,
  app: Placement['apps'][number],
  stagedApp: string,
  placing: Placing,
  options: ForceOption,
): Promise<void> {
  const { system, paths } = context
  if (!(await pathExists(app.path))) {
    await mkdir(paths.appDir, { recursive: true })
    await movePath(stagedApp, app.path)
    return
  }

  const pids = await system.runningPids(app.path)
  if (pids.length > 0) {
    // It was started while the download ran: ask now.
    if (!placing.mayQuit.has(app.path))
      await requireConsent(context.prompter, options.force, quitQuestion(app.name))
    // Noted first: an App that finishes closing only after the wait gave up is opened again too.
    placing.relaunch.push(app.path)
    await system.quitApp(app.path, pids, options.force)
  }
  // Keep the current App within reach until the new one is in place.
  await mkdir(paths.replacedDir, { recursive: true })
  const holder = await mkdtemp(path.join(paths.replacedDir, 'app-'))
  const aside = path.join(holder, app.name)
  await movePath(app.path, aside)
  try {
    await movePath(stagedApp, app.path)
  } catch (error) {
    // Put the current App back. If even that fails it stays aside, and the error says where.
    await movePath(aside, app.path).catch(() => {
      throw new PandaError(
        'SYSTEM_ERROR',
        `${app.name} could not be replaced, and the one that was there could not be put back.`,
        { hint: `It is kept at ${aside}. Move it back to ${paths.appDir} yourself.`, cause: error },
      )
    })
    await rm(holder, { recursive: true, force: true })
    throw error
  }
  try {
    await system.trash(aside)
    await rm(holder, { recursive: true, force: true })
  } catch {
    // The new App is in place, so the Install goes on; the replaced App stays where it can be found.
    placing.warnings.push(
      `${app.name} could not be moved to the Trash; the one that was replaced is kept at ${aside}`,
    )
  }
}

/** Moves one unpacked Bin into Pandabrew's folder and links it onto `PATH`. */
async function placeBin(
  context: InstallContext,
  bin: Placement['bins'][number],
  stagedBin: string,
  receipt: Receipt | undefined,
): Promise<void> {
  await mkdir(path.dirname(bin.target), { recursive: true })
  await rm(bin.target, { force: true })
  await movePath(stagedBin, bin.target)
  await mkdir(context.paths.binDir, { recursive: true })
  // A file that is not our link was agreed to be replaced: keep it recoverable.
  const ours = await isOwnLink(
    receipt,
    bin.path,
    path.dirname(path.dirname(path.dirname(bin.target))),
  )
  if (!ours && (await pathExists(bin.path))) await context.system.trash(bin.path)
  // Create the link beside its final place and rename it: the command never disappears.
  const temporary = `${bin.path}.pandabrew-${process.pid}`
  await rm(temporary, { force: true })
  await symlink(bin.target, temporary)
  await rename(temporary, bin.path)
}

/**
 * Removes what the previous Artifact of a Package had and the new one does not.
 *
 * It runs after the Receipt is written, so nothing here may fail the Install: whatever
 * cannot be removed becomes a warning in `placing.warnings` that names where it is.
 */
async function removeLeftovers(
  context: InstallContext,
  name: string,
  previous: Receipt,
  placement: Placement,
  placing: Placing,
  options: ForceOption,
): Promise<void> {
  for (const old of previous.apps) {
    const kept = placement.apps.some((app) => samePlace(app.path, old.path))
    if (kept || !(await pathExists(old.path))) continue
    const warning = await removeLeftoverApp(context, name, old, placing, options)
    if (warning !== undefined) placing.warnings.push(warning)
  }
  for (const old of previous.bins) {
    const kept = placement.bins.some((bin) => samePlace(bin.path, old.path))
    if (kept || !(await isLinkTo(old.path, old.target))) continue
    await rm(old.path, { force: true }).catch(() => {
      placing.warnings.push(`${old.path} could not be removed; remove it yourself`)
    })
  }
  const previousShown = formatVersion(previous.version, previous.revision)
  if (previousShown !== placement.shown) {
    const folder = path.join(context.paths.packagesDir, name, previousShown)
    await rm(folder, { recursive: true, force: true }).catch(() => {
      placing.warnings.push(`${folder} could not be removed; remove it yourself`)
    })
  }
}

/**
 * Moves one App that the new Artifact left out to the Trash.
 *
 * A running App is quit only when the user agreed to that before the download. When the
 * Trash refuses the App, it is kept in `paths.replacedDir`, where `panda doctor` reminds of it.
 *
 * @returns A warning when the App is still somewhere on this Mac, otherwise `undefined`.
 */
async function removeLeftoverApp(
  context: InstallContext,
  name: string,
  old: Receipt['apps'][number],
  placing: Placing,
  options: ForceOption,
): Promise<string | undefined> {
  const { system, paths } = context
  const pids = await system.runningPids(old.path)
  if (pids.length > 0) {
    // Started after the questions were asked, or it does not quit: better left than ended unasked.
    const quit =
      placing.mayQuit.has(old.path) &&
      (await system.quitApp(old.path, pids, options.force).then(
        () => true,
        () => false,
      ))
    if (!quit)
      return `${old.name} is no longer part of ${name} but is running; it stays at ${old.path}`
  }
  try {
    await system.trash(old.path)
    return undefined
  } catch {
    // Not in the Trash: keep it where it can be found instead of leaving it without a Receipt.
    try {
      await mkdir(paths.replacedDir, { recursive: true })
      const aside = path.join(await mkdtemp(path.join(paths.replacedDir, 'app-')), old.name)
      await movePath(old.path, aside)
      return `${old.name} could not be moved to the Trash; it is kept at ${aside}`
    } catch {
      return `${old.name} could not be moved to the Trash and is still at ${old.path}; remove it yourself`
    }
  }
}

/** Warns when installed Bins would not be found because their folder is not on `PATH`. */
function pathWarnings(context: InstallContext, placement: Placement): string[] {
  const onPath = (context.env.PATH ?? '').split(':').includes(context.paths.binDir)
  if (placement.bins.length === 0 || onPath) return []
  const names = placement.bins.map((bin) => bin.name).join(', ')
  return [`${context.paths.binDir} is not on your PATH; add it to run ${names}`]
}

function replaceQuestion(target: string): { question: string; refusal: string } {
  return {
    question: `${target} was not installed by Pandabrew. Replace it? The current one moves to the Trash.`,
    refusal: `${target} already exists and was not installed by Pandabrew.`,
  }
}

function isSameArtifact(receipt: Receipt, artifact: Artifact): boolean {
  // The digest too: a build that was withdrawn and published again takes the same Version and Revision.
  return (
    receipt.version === artifact.version &&
    receipt.revision === artifact.revision &&
    receipt.digest === artifact.digest
  )
}

/** Tells whether everything a Receipt names is still where it was put. */
async function isIntact(receipt: Receipt): Promise<boolean> {
  const present = await Promise.all([
    ...receipt.apps.map((app) => pathExists(app.path)),
    // The link alone is not the command: the file it points at must be there too.
    ...receipt.bins.map(
      async (bin) => (await isLinkTo(bin.path, bin.target)) && (await pathExists(bin.target)),
    ),
  ])
  return present.every(Boolean)
}

/**
 * Tells whether the file at a Bin path still is the link Pandabrew made there.
 *
 * A Receipt that names the path is not enough: the user may have put a file of their own
 * in its place since, and that file must not be replaced without a question.
 *
 * @param receipt - The Receipt of the Package being installed, if it has one.
 * @param binPath - The path of the link in the Bin folder.
 * @param packageDir - The folder that holds the files of this Package's Bins.
 */
async function isOwnLink(
  receipt: Receipt | undefined,
  binPath: string,
  packageDir: string,
): Promise<boolean> {
  const recorded = receipt?.bins.find((installed) => samePlace(installed.path, binPath))
  if (recorded === undefined) return false
  if (await isLinkTo(binPath, recorded.target)) return true
  // An upgrade that stopped half way has already pointed the link at the new Artifact.
  // Only Pandabrew writes into the folder of a Package, so such a link is still its own.
  const target = await readlink(binPath).catch(() => undefined)
  return target !== undefined && target.startsWith(`${packageDir}${path.sep}`)
}

/**
 * Words the question about a running App that has to quit.
 *
 * The hint names the safe way first: `--force` also ends an App that stays open, which
 * loses unsaved work, so a script should not reach for it by default.
 *
 * @param appName - The App's file name.
 * @param question - What a person is asked.
 */
function quitQuestion(
  appName: string,
  question = `${appName} is running. Quit it to continue? It is opened again afterwards.`,
): { question: string; refusal: string; hint: string } {
  return {
    question,
    refusal: `${appName} is running.`,
    hint: `Quit ${appName} and run the command again. --force quits it for you, and ends it if it stays open.`,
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

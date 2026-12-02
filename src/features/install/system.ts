import { access, mkdir, realpath, rename } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { PandaError } from '../../core/errors.ts'
import { exec } from '../../core/exec.ts'
import { movePath } from '../../core/fs.ts'
import type { PandaPaths } from '../../core/paths.ts'

/** How long a running App gets to quit after it was asked, before anything else is tried. */
const QUIT_GRACE_MS = 5_000
/** How long an App gets after that: to exit after SIGTERM with `--force`, to finish closing without it. */
const TERM_GRACE_MS = 10_000
const POLL_MS = 100

/**
 * Moves the item at `argv[0]` to the user's Trash with `NSFileManager`, which needs neither
 * Finder automation consent nor Full Disk Access. The out-parameters are passed as null:
 * reading them back crashes `osascript`.
 */
const TRASH_SCRIPT = `ObjC.import("Foundation");
function run(argv) {
  const url = $.NSURL.fileURLWithPath(argv[0]);
  const ok = $.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, null, null);
  if (!ok) { throw new Error("could not move to the Trash"); }
}`

/**
 * The things install, upgrade and uninstall do to the Mac beyond moving their own files.
 *
 * It is an interface so that the tests can install into temporary folders with a fake
 * that "runs" and "quits" apps, while the product talks to macOS.
 */
export type MacSystem = {
  /**
   * Finds the processes started from the main executable of an App at a given place.
   *
   * @param appPath - Path of the `.app` bundle.
   * @returns Their process ids; empty when the App is not running.
   */
  runningPids(appPath: string): Promise<number[]>
  /**
   * Asks a running App to quit, the way Cmd-Q does, and waits until it is gone.
   *
   * An App that stays open may be asking about unsaved work, so it is sent a signal only
   * when `force` is set. Without it the App gets the same time to finish closing.
   *
   * @param appPath - Path of the `.app` bundle.
   * @param pids - The processes found by {@link MacSystem.runningPids}.
   * @param force - Whether an App that does not quit may be ended with SIGTERM.
   * @throws PandaError `SYSTEM_ERROR` when the App is still running at the end.
   */
  quitApp(appPath: string, pids: number[], force: boolean): Promise<void>
  /**
   * Opens an App without bringing it to the front.
   *
   * @param appPath - Path of the `.app` bundle.
   */
  launchApp(appPath: string): Promise<void>
  /**
   * Moves a file or folder to the Trash instead of deleting it.
   *
   * @param target - Path of the item.
   * @throws PandaError `SYSTEM_ERROR` when it cannot be moved.
   */
  trash(target: string): Promise<void>
  /**
   * Removes the quarantine mark that an archive may carry from the Mac it was built on.
   *
   * A quarantined app that is not notarized is refused by Gatekeeper; an Artifact is the user's own build.
   *
   * @param target - Path of the item; applied to everything below it.
   */
  stripQuarantine(target: string): Promise<void>
}

/**
 * Creates the {@link MacSystem} that talks to macOS.
 *
 * @param paths - `trashDir`, when set, replaces the user's Trash.
 * @param grace - How long an App gets to quit and, after that, to exit; shortened by tests.
 * @returns The system.
 */
export function createMacSystem(
  paths: PandaPaths,
  grace: { quitMs: number; termMs: number } = { quitMs: QUIT_GRACE_MS, termMs: TERM_GRACE_MS },
): MacSystem {
  return {
    async runningPids(appPath) {
      const result = await exec('/bin/ps', ['-axww', '-o', 'pid=,comm='])
      // ps reports the executable with symlinks resolved (/tmp is /private/tmp), so look for both spellings.
      const resolved = await realpath(appPath).catch(() => appPath)
      const prefixes = [`${appPath}/Contents/MacOS/`, `${resolved}/Contents/MacOS/`]
      const pids: number[] = []
      for (const line of result.stdout.split('\n')) {
        const match = /^\s*(\d+)\s(.*)$/.exec(line)
        const executable = match?.[2]
        // Only the main executable counts; helper processes live under Contents/Frameworks and die with it.
        if (executable !== undefined && prefixes.some((prefix) => executable.startsWith(prefix))) {
          pids.push(Number(match?.[1]))
        }
      }
      return pids
    },

    async quitApp(appPath, pids, force) {
      // Ask the way Cmd-Q does, so the App can save its state. AppleScript takes a full path as the application.
      const quoted = appPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      await exec('/usr/bin/osascript', ['-e', `tell application "${quoted}" to quit`], {
        timeoutMs: grace.quitMs,
      })
      if (await waitForExit(pids, grace.quitMs)) return
      // Still open: it may be asking whether to save. Ending it now would lose that work,
      // so only --force goes on to a signal. Without it the App gets the same time to finish closing.
      if (!force) {
        if (await waitForExit(pids, grace.termMs)) return
        throw new PandaError('SYSTEM_ERROR', `${path.basename(appPath)} did not quit.`, {
          hint: 'It may be asking about unsaved work. Finish in the App and run the command again, or pass --force to end it.',
        })
      }

      // It did not answer (no consent for automation, or no event loop): signal it.
      for (const pid of pids) {
        try {
          process.kill(pid, 'SIGTERM')
        } catch {
          // Already gone.
        }
      }
      if (await waitForExit(pids, grace.termMs)) return
      throw new PandaError('SYSTEM_ERROR', `${path.basename(appPath)} did not quit.`, {
        hint: 'Quit it yourself and run the command again.',
      })
    },

    async launchApp(appPath) {
      await exec('/usr/bin/open', ['-g', appPath])
    },

    async trash(target) {
      // A folder chosen by the user (and by the tests) instead of the system Trash.
      if (paths.trashDir !== undefined) {
        await mkdir(paths.trashDir, { recursive: true })
        // The folder may be on another volume, where a plain rename fails.
        await movePath(target, await freeName(paths.trashDir, path.basename(target)))
        return
      }
      const result = await exec('/usr/bin/osascript', [
        '-l',
        'JavaScript',
        '-e',
        TRASH_SCRIPT,
        target,
      ])
      if (result.code === 0) return

      // No scripting available: a plain move into the Trash folder is the next best thing.
      const trashDir = path.join(os.homedir(), '.Trash')
      try {
        await rename(target, await freeName(trashDir, path.basename(target)))
      } catch {
        throw new PandaError('SYSTEM_ERROR', `${target} could not be moved to the Trash.`, {
          hint: 'Move it away yourself and run the command again.',
        })
      }
    },

    async stripQuarantine(target) {
      // Exits non-zero when the attribute is not there, which is the usual case.
      await exec('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', target])
    },
  }
}

/** Waits until none of the processes exists any more; `false` when the time runs out first. */
async function waitForExit(pids: number[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (pids.every((pid) => !isAlive(pid))) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

/** Signal 0 checks for existence without touching the process. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Picks a name in `dir` that is not taken: `Rnote.app`, then `Rnote 2.app`, `Rnote 3.app` and so on, as Finder does. */
async function freeName(dir: string, name: string): Promise<string> {
  const extension = path.extname(name)
  const base = name.slice(0, name.length - extension.length)
  for (let count = 1; ; count++) {
    const candidate = path.join(dir, count === 1 ? name : `${base} ${count}${extension}`)
    const taken = await access(candidate).then(
      () => true,
      () => false,
    )
    if (!taken) return candidate
  }
}

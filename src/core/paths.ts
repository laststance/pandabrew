import os from 'node:os'
import path from 'node:path'

/** Every place on this Mac that Pandabrew reads or writes. */
export type PandaPaths = {
  /** Pandabrew's own folder, `~/.config/.pandabrew`: configuration, Receipts and the files of installed Bins. */
  home: string
  /** The file that holds the registered Registry. */
  configFile: string
  /** Its modification time says when Pandabrew last looked for a newer version of itself. */
  updateCheckFile: string
  /** One Receipt file per installed Package. */
  receiptsDir: string
  /** The executables of installed Bins, by Package and version. */
  packagesDir: string
  /** Downloads and unpacked Artifacts before they are put in place. */
  tmpDir: string
  /**
   * Where an App that is being replaced waits until the new one is in place. It stays
   * there when the Trash refuses it, so that no cleanup can take it along.
   */
  replacedDir: string
  /** Where Apps are installed. */
  appDir: string
  /** Where a link to each installed Bin is created; it has to be on `PATH`. */
  binDir: string
  /** Replaced files go here instead of the user's Trash when set. */
  trashDir: string | undefined
}

/**
 * Works out where Pandabrew keeps its files and where it installs.
 *
 * Called once per command by `createRuntime`. The environment variables exist so
 * that the tests and a careful user can point Pandabrew away from `/Applications`.
 *
 * @param env - `PANDABREW_HOME`, `PANDABREW_APP_DIR`, `PANDABREW_BIN_DIR` and `PANDABREW_TRASH_DIR` override the defaults.
 * @param homeDir - The user's home folder.
 * @returns The resolved locations; nothing is created.
 *
 * @example
 * ```ts
 * resolvePaths({}, '/Users/panda').appDir // '/Applications'
 * ```
 */
export function resolvePaths(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = os.homedir(),
): PandaPaths {
  // Inside `.config`, so that Pandabrew adds nothing to the home folder itself.
  const home = path.resolve(env.PANDABREW_HOME || path.join(homeDir, '.config', '.pandabrew'))
  return {
    home,
    configFile: path.join(home, 'config.json'),
    updateCheckFile: path.join(home, 'last-update-check'),
    receiptsDir: path.join(home, 'receipts'),
    packagesDir: path.join(home, 'packages'),
    tmpDir: path.join(home, 'tmp'),
    replacedDir: path.join(home, 'replaced'),
    appDir: path.resolve(env.PANDABREW_APP_DIR || '/Applications'),
    binDir: path.resolve(env.PANDABREW_BIN_DIR || path.join(homeDir, '.local', 'bin')),
    trashDir: env.PANDABREW_TRASH_DIR ? path.resolve(env.PANDABREW_TRASH_DIR) : undefined,
  }
}

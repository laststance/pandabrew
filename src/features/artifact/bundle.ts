import { stat } from 'node:fs/promises'
import path from 'node:path'

import { PandaError } from '../../core/errors.ts'
import { exec } from '../../core/exec.ts'

/** What Pandabrew needs to know about an App, read from its `Info.plist`. */
export type AppInfo = {
  /** `CFBundleIdentifier`, used to ask a running App to quit. */
  bundleId: string | undefined
  /** `CFBundleShortVersionString`, or `CFBundleVersion` when the former is missing. */
  version: string | undefined
  /** Absolute path of the main executable (`Contents/MacOS/<CFBundleExecutable>`). */
  executable: string | undefined
}

/**
 * Reads the identity of an App from its `Info.plist`.
 *
 * `panda publish` takes the Version and the architecture from it; `panda install` and
 * `uninstall` use the bundle identifier and executable to find and quit a running App.
 * `plutil` reads the file, so binary and XML property lists both work.
 *
 * @param appPath - Path of the `.app` bundle.
 * @returns The fields that are present.
 * @throws PandaError `INVALID_INPUT` when the folder has no `Contents/Info.plist`.
 *
 * @example
 * ```ts
 * const { version } = await readAppInfo('/Applications/Rnote.app') // '1.0.0'
 * ```
 */
export async function readAppInfo(appPath: string): Promise<AppInfo> {
  const plist = path.join(appPath, 'Contents', 'Info.plist')
  const exists = await stat(plist).then(
    (stats) => stats.isFile(),
    () => false,
  )
  if (!exists) {
    throw new PandaError(
      'INVALID_INPUT',
      `${appPath} is not an app bundle: it has no Contents/Info.plist.`,
    )
  }

  const [bundleId, shortVersion, buildVersion, executableName] = await Promise.all([
    readPlistString(plist, 'CFBundleIdentifier'),
    readPlistString(plist, 'CFBundleShortVersionString'),
    readPlistString(plist, 'CFBundleVersion'),
    readPlistString(plist, 'CFBundleExecutable'),
  ])
  return {
    bundleId,
    version: shortVersion ?? buildVersion,
    executable:
      executableName === undefined
        ? undefined
        : path.join(appPath, 'Contents', 'MacOS', executableName),
  }
}

/** Reads one top-level string of a property list; `undefined` when the key is missing or empty. */
async function readPlistString(plist: string, key: string): Promise<string | undefined> {
  const result = await exec('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist])
  // plutil exits with 1 for a missing key.
  if (result.code !== 0) return undefined
  const value = result.stdout.trim()
  return value === '' ? undefined : value
}

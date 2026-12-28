import { mkdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** Homebrew's default for `HOMEBREW_AUTO_UPDATE_SECS`: 24 hours. */
const AUTO_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000

/**
 * Tells whether Pandabrew looked for a newer version of itself in the last 24 hours.
 *
 * `panda upgrade` asks this before its automatic update, so that running it often does
 * not ask GitHub or npm every time. `panda update` does not ask: it always looks.
 *
 * @param file - The file whose modification time is the time of the last check.
 * @param now - The current time.
 * @returns `false` when the file is missing or its time lies in the future.
 */
export async function isUpdateCheckRecent(file: string, now: Date = new Date()): Promise<boolean> {
  const checked = await stat(file).catch(() => undefined)
  if (checked === undefined) return false
  // A Date has whole milliseconds, a file time has fractions: without rounding down, a check made just now lies in the future.
  const age = now.getTime() - Math.floor(checked.mtimeMs)
  return age >= 0 && age < AUTO_UPDATE_INTERVAL_MS
}

/**
 * Remembers that Pandabrew looked for a newer version of itself just now.
 *
 * Called after `panda update` and after the automatic update of `panda upgrade`. A file
 * that cannot be written only means that the next `panda upgrade` looks again.
 *
 * @param file - The file whose modification time is the time of the last check.
 */
export async function recordUpdateCheck(file: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
    .then(() => writeFile(file, ''))
    .catch(() => {})
}

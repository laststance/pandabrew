import { lstat, readdir, readlink, rename, rm } from 'node:fs/promises'
import path from 'node:path'

import { PandaError } from './errors.ts'
import { exec } from './exec.ts'

/** A work folder this old cannot belong to a run that is still going. */
const STALE_WORK_MS = 24 * 60 * 60 * 1000

/**
 * Tells whether something exists at a path, without following a symlink.
 *
 * A dangling link counts as existing: installing over it would still replace something.
 *
 * @param target - The path.
 */
export async function pathExists(target: string): Promise<boolean> {
  return lstat(target).then(
    () => true,
    () => false,
  )
}

/**
 * Tells whether a path is a symlink that points exactly at `destination`.
 *
 * Used to recognise the link Pandabrew created for a Bin before it is replaced or removed.
 *
 * @param link - The path that may be a symlink.
 * @param destination - The expected target.
 */
export async function isLinkTo(link: string, destination: string): Promise<boolean> {
  return readlink(link).then(
    (target) => target === destination,
    () => false,
  )
}

/**
 * Moves a file or folder, also across volumes.
 *
 * Within one volume this is a rename: instant and atomic, which is what puts an App
 * into `/Applications`. Across volumes `ditto` copies the item with all its metadata first.
 *
 * @param source - The item to move.
 * @param destination - Its new path; the parent folder has to exist.
 * @throws PandaError `SYSTEM_ERROR` when the destination cannot be written.
 */
export async function movePath(source: string, destination: string): Promise<void> {
  try {
    await rename(source, destination)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // Another volume: copy, then remove the original.
    if (code === 'EXDEV') {
      const copied = await exec('/usr/bin/ditto', [source, destination])
      // ditto can exit with 0 after the volume ran out of space, so the copy itself is checked.
      const complete = copied.code === 0 && (await holdsTheSame(source, destination))
      if (!complete) {
        // Leave nothing half-copied behind: the item stays whole where it was.
        await rm(destination, { recursive: true, force: true })
        throw new PandaError(
          'SYSTEM_ERROR',
          `Could not copy to ${destination}: ${copied.stderr.trim() || 'the copy is incomplete'}`,
          { hint: 'Check the free space on that volume.' },
        )
      }
      await rm(source, { recursive: true, force: true })
      return
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new PandaError('SYSTEM_ERROR', `No permission to write ${destination}.`, {
        hint: 'Set PANDABREW_APP_DIR or PANDABREW_BIN_DIR to a folder you can write, such as ~/Applications.',
      })
    }
    throw error
  }
}

/**
 * Removes the work folders that interrupted runs left behind.
 *
 * An Install or a Publish removes its own work folder when it ends, but not when it is
 * stopped with Ctrl-C: the archive of a large App would then stay for good. Called before
 * a new work folder is made. Folders younger than a day are left alone, because another
 * `panda` may still be using them.
 *
 * @param tmpDir - Pandabrew's folder for work in progress.
 * @param now - The current time.
 */
export async function removeStaleWork(tmpDir: string, now: Date): Promise<void> {
  const entries = await readdir(tmpDir).catch(() => [])
  for (const entry of entries) {
    // Only what an Install or a Publish made: the folder may hold other things of the user's.
    if (!entry.startsWith('install-') && !entry.startsWith('publish-')) continue
    const folder = path.join(tmpDir, entry)
    const stats = await lstat(folder).catch(() => undefined)
    // Gone already, or young enough to be in use.
    if (stats === undefined || now.getTime() - stats.mtimeMs < STALE_WORK_MS) continue
    // Best effort: a folder that cannot be removed must not stop the command that found it.
    await rm(folder, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Tells whether two paths name the same place on a Mac.
 *
 * The default macOS volume ignores the case of letters and the Unicode form of a name:
 * `STRATA.app` and `Strata.app` are one folder. Whoever decides that two paths differ by
 * comparing strings would take a renamed App for a second one, and remove it.
 *
 * @param first - One path.
 * @param second - The other path.
 *
 * @example
 * ```ts
 * samePlace('/Applications/STRATA.app', '/Applications/Strata.app') // => true
 * ```
 */
export function samePlace(first: string, second: string): boolean {
  return first.normalize('NFC').toLowerCase() === second.normalize('NFC').toLowerCase()
}

/**
 * Tells whether two file trees hold the same entries: the same paths, kinds, file sizes and link targets.
 *
 * {@link movePath} asks this after copying to another volume, before it removes the original.
 *
 * @param first - One tree.
 * @param second - The other tree.
 */
async function holdsTheSame(first: string, second: string): Promise<boolean> {
  const [one, other] = await Promise.all([listTree(first), listTree(second)])
  return one.length === other.length && one.every((entry, index) => entry === other[index])
}

/** Lists every entry below a path as `kind name detail`, in a stable order. */
async function listTree(root: string): Promise<string[]> {
  const entries: string[] = []
  const walk = async (file: string, name: string): Promise<void> => {
    const stats = await lstat(file)
    if (stats.isSymbolicLink()) {
      entries.push(`link ${name} ${await readlink(file)}`)
    } else if (stats.isDirectory()) {
      entries.push(`folder ${name}`)
      for (const child of await readdir(file))
        await walk(path.join(file, child), `${name}/${child}`)
    } else {
      entries.push(`file ${name} ${stats.size}`)
    }
  }
  await walk(root, '.')
  // HFS+ gives names back decomposed: compare them in one form.
  return entries.map((entry) => entry.normalize('NFC')).sort((a, b) => a.localeCompare(b))
}

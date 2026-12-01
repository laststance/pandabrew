import { lstat, readlink, rename, rm } from 'node:fs/promises'

import { PandaError } from './errors.ts'
import { exec } from './exec.ts'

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
      if (copied.code !== 0) {
        throw new PandaError(
          'SYSTEM_ERROR',
          `Could not copy to ${destination}: ${copied.stderr.trim()}`,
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

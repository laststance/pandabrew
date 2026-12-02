import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, readlink } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'

import { PandaError } from '../../core/errors.ts'

/** How many files are hashed at the same time. */
const HASH_CONCURRENCY = 8

/** What {@link digestTree} learned about a set of files. */
export type TreeDigest = {
  /** `sha256:<hex>` over names, kinds, executable bits, link targets and file contents. */
  digest: string
  /** Sum of the sizes of all regular files. */
  totalBytes: number
  /** Number of regular files. */
  fileCount: number
}

/** One entry of the walk, in the order it contributes to the digest. */
type Entry =
  | { kind: 'dir'; name: string }
  | { kind: 'link'; name: string; target: string }
  | { kind: 'file'; name: string; file: string; executable: boolean; size: number; sha256?: string }

/**
 * Computes the SHA-256 of a file without loading it into memory.
 *
 * @param file - Path of the file.
 * @returns Lower-case hex digest.
 */
export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return hash.digest('hex')
}

/**
 * Fingerprints the content of Apps and Bins, independent of how they are archived.
 *
 * Two builds get the same digest exactly when they hold the same files with the same
 * content, executable bits and symlinks. `panda publish` compares it with the latest
 * Artifact to skip a Publish that would change nothing; timestamps and owners do not count.
 *
 * @param roots - Paths of the Apps and Bins. Each contributes under its own file name.
 * @returns The digest, and the size and number of the files it covers.
 * @throws PandaError `INVALID_INPUT` when the tree holds something that is not a file, folder or symlink.
 *
 * @example
 * ```ts
 * const { digest } = await digestTree(['/Applications/Rnote.app'])
 * ```
 */
export async function digestTree(roots: string[]): Promise<TreeDigest> {
  const entries: Entry[] = []
  // The order of the roots must not change the digest.
  const sorted = [...roots].sort((a, b) => compareNames(path.basename(a), path.basename(b)))
  for (const root of sorted) await walk(root, path.basename(root), entries)

  const files = entries.filter((entry) => entry.kind === 'file')
  let next = 0
  // A small pool: each worker takes the next file until none is left.
  const workers = Array.from({ length: Math.min(HASH_CONCURRENCY, files.length) }, async () => {
    for (let file = files[next++]; file !== undefined; file = files[next++]) {
      file.sha256 = await sha256File(file.file)
    }
  })
  await Promise.all(workers)

  const hash = createHash('sha256')
  let totalBytes = 0
  for (const entry of entries) {
    // NUL separates the fields: it cannot appear in a file name or a link target.
    if (entry.kind === 'dir') hash.update(`d\0${entry.name}\0`)
    else if (entry.kind === 'link') hash.update(`l\0${entry.name}\0${entry.target}\0`)
    else {
      hash.update(`f\0${entry.name}\0${entry.executable ? 'x' : '-'}\0${entry.sha256}\0`)
      totalBytes += entry.size
    }
  }
  return { digest: `sha256:${hash.digest('hex')}`, totalBytes, fileCount: files.length }
}

/** Adds `file` and everything below it to `entries`, folders before their content, names in byte order. */
async function walk(file: string, name: string, entries: Entry[]): Promise<void> {
  const stats = await lstat(file)
  if (stats.isSymbolicLink()) {
    entries.push({ kind: 'link', name, target: await readlink(file) })
    return
  }
  if (stats.isFile()) {
    entries.push({
      kind: 'file',
      name,
      file,
      executable: (stats.mode & 0o111) !== 0,
      size: stats.size,
    })
    return
  }
  if (!stats.isDirectory()) {
    throw new PandaError('INVALID_INPUT', `${file} is not a file, folder or symlink.`)
  }
  entries.push({ kind: 'dir', name })
  const children = (await readdir(file)).sort(compareNames)
  for (const child of children) await walk(path.join(file, child), `${name}/${child}`, entries)
}

/** Orders names by code unit, so the digest does not depend on the locale. */
function compareNames(a: string, b: string): number {
  if (a < b) return -1
  return a > b ? 1 : 0
}

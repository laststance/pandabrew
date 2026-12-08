import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir } from 'node:fs/promises'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'

import { PandaError } from '../../core/errors.ts'

/** macOS's own bsdtar: it keeps symlinks, permissions and extended attributes of app bundles. */
const TAR = '/usr/bin/tar'
/**
 * Level 9 packs a 280 MB Electron app to 107 MB in about 3 seconds on one thread; gzip needs 7 seconds
 * for 125 MB. Multi-threaded zstd is not used: Node 24 and Bun 1.4 fail with "stream.push() after EOF"
 * on large inputs at several levels.
 */
const ZSTD_LEVEL = 9

/** Size and checksum of an archive file, as recorded in the Manifest. */
export type ArchiveInfo = {
  size: number
  /** Lower-case hex SHA-256 of the archive file. */
  sha256: string
}

/**
 * Packs Apps and Bins into one Artifact archive (`.tar.zst`).
 *
 * Every source lands at the root of the archive under its own file name, wherever it
 * lives on disk. `tar` writes the stream and zstd compresses it in this process, so
 * no tool beyond macOS itself is needed. Called by `panda publish`.
 *
 * @param sources - Absolute paths of the Apps and Bins; their file names must differ.
 * @param archive - Path of the archive file to write.
 * @param onProgress - Called with the number of uncompressed bytes packed so far.
 * @returns Size and SHA-256 of the written archive.
 * @throws PandaError `SYSTEM_ERROR` when `tar` fails.
 *
 * @example
 * ```ts
 * const { sha256 } = await createArchive(['/Applications/Rnote.app'], '/tmp/rnote-1.0.0-arm64.tar.zst')
 * ```
 */
export async function createArchive(
  sources: string[],
  archive: string,
  onProgress?: (packedBytes: number) => void,
): Promise<ArchiveInfo> {
  const args = ['-cf', '-']
  // "-C <folder> ./<name>" stores each source by its file name alone. The "./" keeps tar from
  // reading a name as something else: "@name" would mean "the entries of that archive".
  for (const source of sources) args.push('-C', path.dirname(source), `./${path.basename(source)}`)
  const tar = spawn(TAR, args, { stdio: ['ignore', 'pipe', 'pipe'] })

  const hash = createHash('sha256')
  let size = 0
  let packed = 0
  const countPacked = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      packed += chunk.length
      onProgress?.(packed)
      done(null, chunk)
    },
  })
  const measureArchive = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk)
      size += chunk.length
      done(null, chunk)
    },
  })
  const compress = zlib.createZstdCompress({
    params: { [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL },
  })

  await settle(
    tar,
    pipeline(tar.stdout, countPacked, compress, measureArchive, createWriteStream(archive)),
  )
  return { size, sha256: hash.digest('hex') }
}

/**
 * Unpacks an Artifact archive into a folder.
 *
 * Called by `panda install` after the checksum of the download was verified. `tar`
 * refuses entries that would escape the folder (absolute paths, `..`, symlink tricks).
 *
 * @param archive - Path of the `.tar.zst` file.
 * @param destination - Folder to unpack into; created when missing.
 * @param onProgress - Called with the number of archive bytes read so far.
 * @returns The names at the root of the archive, sorted.
 * @throws PandaError `SYSTEM_ERROR` when the archive is damaged or `tar` fails.
 */
export async function extractArchive(
  archive: string,
  destination: string,
  onProgress?: (readBytes: number) => void,
): Promise<string[]> {
  await mkdir(destination, { recursive: true })
  const tar = spawn(TAR, ['-xf', '-', '-C', destination], { stdio: ['pipe', 'ignore', 'pipe'] })

  let read = 0
  const countRead = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      read += chunk.length
      onProgress?.(read)
      done(null, chunk)
    },
  })
  const streams = pipeline(
    createReadStream(archive),
    countRead,
    zlib.createZstdDecompress(),
    tar.stdin,
  ).catch((error: unknown) => {
    // bsdtar exits at the end-of-archive marker without reading the zero padding after it, so
    // writing the rest fails. A tar that failed instead is still reported by settle.
    if (!isClosedByTar(error)) throw error
  })
  await settle(tar, streams)
  return (await readdir(destination)).sort()
}

/** Whether a stream error only says that `tar` closed its stdin before all input was written. */
function isClosedByTar(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EPIPE' || code === 'ERR_STREAM_PREMATURE_CLOSE'
}

/**
 * Waits for both `tar` and the stream around it, and reports the failure that explains the most.
 *
 * When `tar` dies, the stream fails too (with a bare `EPIPE`), so the message of `tar` wins.
 */
async function settle(tar: ChildProcess, streams: Promise<void>): Promise<void> {
  let stderr = ''
  tar.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
  const exited = new Promise<number>((resolve, reject) => {
    tar.on('error', reject)
    tar.on('close', (code) => resolve(code ?? -1))
  })

  const [exit, stream] = await Promise.allSettled([exited, streams])
  // The stream broke first (disk full, damaged archive): make sure tar does not linger.
  if (stream.status === 'rejected') tar.kill()

  if (exit.status === 'rejected' || exit.value !== 0) {
    const detail =
      stderr.trim() ||
      (exit.status === 'rejected' ? String(exit.reason) : `exit code ${exit.value}`)
    throw new PandaError('SYSTEM_ERROR', `tar failed: ${detail}`)
  }
  if (stream.status === 'rejected') {
    const reason: unknown = stream.reason
    throw new PandaError('SYSTEM_ERROR', `The archive could not be processed: ${String(reason)}`, {
      cause: reason,
    })
  }
}

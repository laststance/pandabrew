import { open } from 'node:fs/promises'

import { PandaError } from '../../core/errors.ts'
import type { Arch, HostArch } from '../registry/manifest.ts'

/** `cputype` values of the Mach-O header (`<mach/machine.h>`). */
const CPU_TYPE_X86_64 = 0x01000007
const CPU_TYPE_ARM64 = 0x0100000c

/** Magic numbers at the start of a Mach-O file, read as big-endian. */
const MH_MAGIC_64_LE = 0xcffaedfe
const MH_MAGIC_64_BE = 0xfeedfacf
const MH_MAGIC_32_LE = 0xcefaedfe
const MH_MAGIC_32_BE = 0xfeedface
const FAT_MAGIC = 0xcafebabe
const FAT_MAGIC_64 = 0xcafebabf
/** A Java class file starts with the same bytes as a fat binary; its "architecture count" is its class version. */
const MAX_FAT_ARCHS = 30

/**
 * Reads which CPU architectures an executable is built for.
 *
 * `panda publish` uses this to record the architecture of an Artifact, so that
 * `panda install` can refuse an Artifact that cannot run on a Mac.
 *
 * @param file - Path of the executable.
 * @returns The architectures of a Mach-O binary (empty when it holds none that current Macs run),
 * or `undefined` when the file is not Mach-O, such as a shell script.
 *
 * @example
 * ```ts
 * await readMachOArchs('/Applications/Rnote.app/Contents/MacOS/Rnote') // ['arm64']
 * ```
 */
export async function readMachOArchs(file: string): Promise<HostArch[] | undefined> {
  const handle = await open(file, 'r')
  try {
    const header = Buffer.alloc(4096)
    const { bytesRead } = await handle.read(header, 0, header.length, 0)
    if (bytesRead < 8) return undefined

    const magic = header.readUInt32BE(0)
    // A thin 64-bit binary: one architecture, stored in the file's own byte order.
    if (magic === MH_MAGIC_64_LE) return toArchs([header.readInt32LE(4)])
    if (magic === MH_MAGIC_64_BE) return toArchs([header.readInt32BE(4)])
    // 32-bit Mach-O: a real binary, but no current Mac runs it.
    if (magic === MH_MAGIC_32_LE || magic === MH_MAGIC_32_BE) return []

    return readFatArchs(header, bytesRead)
  } finally {
    await handle.close()
  }
}

/**
 * Reads the architecture table of a fat (universal) binary.
 *
 * @param header - The first bytes of the file.
 * @param bytesRead - How many of them are valid.
 * @returns The architectures, or `undefined` when the bytes are not a fat header.
 */
function readFatArchs(header: Buffer, bytesRead: number): HostArch[] | undefined {
  const magic = header.readUInt32BE(0)
  if (magic !== FAT_MAGIC && magic !== FAT_MAGIC_64) return undefined
  const count = header.readUInt32BE(4)
  if (count === 0 || count > MAX_FAT_ARCHS) return undefined

  // A big-endian table with one entry per architecture.
  const entrySize = magic === FAT_MAGIC ? 20 : 32
  const cpuTypes: number[] = []
  for (let index = 0; index < count; index++) {
    const offset = 8 + index * entrySize
    // The table is longer than what was read: ignore the rest.
    if (offset + 4 > bytesRead) break
    cpuTypes.push(header.readInt32BE(offset))
  }
  return toArchs(cpuTypes)
}

/** Keeps the CPU types current Macs run, in a stable order. */
function toArchs(cpuTypes: number[]): HostArch[] {
  const archs: HostArch[] = []
  if (cpuTypes.includes(CPU_TYPE_ARM64)) archs.push('arm64')
  if (cpuTypes.includes(CPU_TYPE_X86_64)) archs.push('x64')
  return archs
}

/**
 * Decides the architecture of an Artifact from its executables.
 *
 * @param executables - For each main executable: its architectures, or `undefined` when it is not Mach-O.
 * @returns `arm64` or `x64` when every binary supports only that one, `universal` when every binary
 * supports both or the Artifact holds only scripts.
 * @throws PandaError `INVALID_INPUT` when no architecture is common to all binaries.
 */
export function combineArchs(executables: (HostArch[] | undefined)[]): Arch {
  const binaries = executables.filter((archs) => archs !== undefined)
  // Only scripts: nothing ties the Artifact to a CPU.
  if (binaries.length === 0) return 'universal'

  const arm64 = binaries.every((archs) => archs.includes('arm64'))
  const x64 = binaries.every((archs) => archs.includes('x64'))
  if (arm64 && x64) return 'universal'
  if (arm64) return 'arm64'
  if (x64) return 'x64'
  throw new PandaError(
    'INVALID_INPUT',
    'The executables share no architecture that a Mac can run.',
    {
      hint: 'Build every App and Bin of the Package for arm64, for x64, or as universal binaries.',
    },
  )
}

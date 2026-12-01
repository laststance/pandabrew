import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

import { PandaError } from '../../core/errors.ts'
import type { Arch } from '../registry/manifest.ts'
import { readAppInfo } from './bundle.ts'
import { digestTree } from './digest.ts'
import { combineArchs, readMachOArchs } from './macho.ts'

/** A file name `tar` and a shell can take literally: no leading dash, no path separator. */
const BIN_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/

/** An App found among the paths given to `panda publish`. */
export type SourceApp = {
  /** File name of the bundle, such as `Rnote.app`. */
  name: string
  /** Absolute path with symlinks resolved. */
  path: string
  /** Version from its `Info.plist`, when it has one. */
  version: string | undefined
}

/** A Bin found among the paths given to `panda publish`. */
export type SourceBin = {
  /** File name, which is also the command name. */
  name: string
  /** Absolute path with symlinks resolved. */
  path: string
}

/** Everything `panda publish` learns from the paths before it talks to the Registry. */
export type Sources = {
  apps: SourceApp[]
  bins: SourceBin[]
  /** The architecture all executables have in common. */
  arch: Arch
  /** Fingerprint of the content, see {@link digestTree}. */
  digest: string
  /** Total size of the files before compression. */
  totalBytes: number
}

/** One path given to `panda publish`, recognised as an App or a Bin. */
type ClassifiedSource = {
  kind: 'app' | 'bin'
  name: string
  path: string
  /** Only for an App. */
  version: string | undefined
  /** The file whose Mach-O header tells the architecture. */
  executable: string | undefined
}

/**
 * Decides whether a path is an App or a Bin and checks that it can be published.
 *
 * @param input - The path as the user typed it.
 * @returns The kind, the resolved path and what is needed to read its architecture.
 * @throws PandaError `INVALID_INPUT` when the path is missing or is neither an App nor an executable file.
 */
async function classifySource(input: string): Promise<ClassifiedSource> {
  const resolved = await realpath(path.resolve(input)).catch(() => {
    throw new PandaError('INVALID_INPUT', `${input} does not exist.`)
  })
  const name = path.basename(resolved)
  const stats = await stat(resolved)

  // An App: a folder whose name ends in ".app".
  if (stats.isDirectory() && name.toLowerCase().endsWith('.app')) {
    if (name.startsWith('-')) {
      throw new PandaError(
        'INVALID_INPUT',
        `"${name}" starts with a dash; rename the App to publish it.`,
      )
    }
    const info = await readAppInfo(resolved)
    return { kind: 'app', name, path: resolved, version: info.version, executable: info.executable }
  }
  // A Bin: a regular file that can be executed.
  if (stats.isFile()) {
    if ((stats.mode & 0o111) === 0) {
      throw new PandaError('INVALID_INPUT', `${input} is not executable.`, {
        hint: `Run \`chmod +x ${input}\` first.`,
      })
    }
    if (!BIN_NAME_PATTERN.test(name)) {
      throw new PandaError('INVALID_INPUT', `"${name}" cannot be used as a command name.`, {
        hint: 'Use letters, digits, ".", "_", "+" and "-", starting with a letter or digit.',
      })
    }
    return { kind: 'bin', name, path: resolved, version: undefined, executable: resolved }
  }
  throw new PandaError('INVALID_INPUT', `${input} is neither an App (.app) nor an executable file.`)
}

/**
 * Looks at the paths given to `panda publish` and sorts them into Apps and Bins.
 *
 * A folder ending in `.app` is an App; an executable file is a Bin. Nothing is copied
 * or changed. The result carries what the Publish needs: names, the Version of the
 * first App, the common architecture and the content digest.
 *
 * @param inputs - Paths as typed by the user, relative or absolute.
 * @returns The Apps and Bins, in the order given.
 * @throws PandaError `INVALID_INPUT` when a path is missing, is neither an App nor an executable file,
 * or two paths have the same file name.
 *
 * @example
 * ```ts
 * const sources = await inspectSources(['release/mac-arm64/Rnote.app'])
 * sources.apps[0]?.version // '1.0.0'
 * ```
 */
export async function inspectSources(inputs: string[]): Promise<Sources> {
  if (inputs.length === 0) {
    throw new PandaError(
      'INVALID_INPUT',
      'Nothing to publish: give the path of an App or an executable file.',
    )
  }

  const apps: SourceApp[] = []
  const bins: SourceBin[] = []
  const executables: string[] = []
  const names = new Set<string>()

  for (const input of inputs) {
    const source = await classifySource(input)
    if (names.has(source.name)) {
      throw new PandaError(
        'INVALID_INPUT',
        `"${source.name}" is given twice. Every App and Bin of a Package needs its own name.`,
      )
    }
    names.add(source.name)

    if (source.kind === 'app')
      apps.push({ name: source.name, path: source.path, version: source.version })
    else bins.push({ name: source.name, path: source.path })
    if (source.executable !== undefined) executables.push(source.executable)
  }

  const machOArchs = await Promise.all(
    executables.map((executable) => readMachOArchs(executable).catch(() => undefined)),
  )
  const tree = await digestTree([...apps, ...bins].map((source) => source.path))
  return {
    apps,
    bins,
    arch: combineArchs(machOArchs),
    digest: tree.digest,
    totalBytes: tree.totalBytes,
  }
}

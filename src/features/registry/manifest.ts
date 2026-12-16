import { z } from 'zod'

import { PandaError } from '../../core/errors.ts'

/** The CPU architectures an Artifact can be built for. `universal` runs on both kinds of Mac. */
export const ARCHS = ['arm64', 'x64', 'universal'] as const
export type Arch = (typeof ARCHS)[number]
/** The architecture of the Mac that runs Pandabrew. */
export type HostArch = Exclude<Arch, 'universal'>

/** A Package name: lower-case words joined by single hyphens, such as `finder-menu`. */
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
/** A Version: no `_` (it introduces the Revision), no `@`, nothing a git tag cannot hold. */
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/
const MAX_NAME_LENGTH = 64
/**
 * The file name of an App: one path segment ending in `.app`, not hidden and not starting with a dash.
 * A Manifest decides where files are written, so a name such as `../../Library/x.app` must never get through.
 */
export const APP_NAME_PATTERN = /^[^/.-][^/]*\.app$/i
/** A git tag written by a Publish: `rnote@1.0.0_2`, or `rnote-1.0.0_2` from before 0.1.0. */
const TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+@-]*$/
/** The file name of a Bin, which is also its command name: no path separator, no leading dot or dash. */
export const BIN_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/

// Loose objects: a field a later version adds survives a Publish made with this one.
const ArtifactSchema = z.looseObject({
  version: z.string().regex(VERSION_PATTERN),
  revision: z.number().int().min(0),
  arch: z.enum(ARCHS),
  /** ISO 8601 time of the Publish. */
  publishedAt: z.string(),
  /** `sha256:<hex>` of the files inside the Artifact, independent of how they were archived. */
  digest: z.string(),
  /** File names of the Apps at the root of the archive, such as `Rnote.app`. */
  apps: z.array(z.string().regex(APP_NAME_PATTERN)),
  /** File names of the Bins at the root of the archive. */
  bins: z.array(z.string().regex(BIN_NAME_PATTERN)),
  /** Where the archive is stored: one asset of one GitHub Release of the Registry. */
  asset: z.looseObject({
    id: z.number().int(),
    /** A plain file name: it is joined to a local folder when the archive is downloaded. */
    name: z.string().regex(BIN_NAME_PATTERN),
    size: z.number().int().min(0),
    /** Hex SHA-256 of the archive file, checked after every download. */
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    /** The git tag of the GitHub Release that holds the asset. */
    tag: z.string().regex(TAG_PATTERN),
  }),
})

const ManifestSchema = z.looseObject({
  schemaVersion: z.literal(1),
  name: z.string().regex(NAME_PATTERN).max(MAX_NAME_LENGTH),
  description: z.string().optional(),
  /** Every Artifact ever published, oldest first. The last one is the latest. */
  artifacts: z.array(ArtifactSchema).min(1),
})

/** The keys of a Manifest that this version writes itself. */
const KNOWN_MANIFEST_KEYS = new Set(['schemaVersion', 'name', 'description', 'artifacts'])

/** One published archive of a Package, as recorded in its Manifest. */
export type Artifact = z.infer<typeof ArtifactSchema>
/** The file in a Registry that describes one Package (`packages/<name>.json`). */
export type Manifest = z.infer<typeof ManifestSchema>

/** What a user asks for with `name`, `name@version` or `name@version_revision`. */
export type PackageSpec = {
  name: string
  version?: string
  revision?: number
}

/**
 * Gives the path of a Package's Manifest inside a Registry.
 *
 * @param name - Package name.
 * @returns Repository path, such as `packages/rnote.json`.
 */
export function manifestPath(name: string): string {
  return `${MANIFESTS_DIR}/${name}.json`
}

/** The folder of a Registry that holds one Manifest per Package. */
export const MANIFESTS_DIR = 'packages'

/**
 * Writes a Version and Revision the way Pandabrew shows and accepts them.
 *
 * Revision 0 is left out, so the first Publish of `1.0.0` is plainly `1.0.0`.
 *
 * @param version - The Version, such as `1.0.0`.
 * @param revision - The Revision; 0 for the first Publish of that Version.
 * @returns `1.0.0` or `1.0.0_2`.
 */
export function formatVersion(version: string, revision: number): string {
  return revision === 0 ? version : `${version}_${revision}`
}

/** Which Artifact of a Package something is about, in the two forms a caller needs. */
export type ArtifactRef = {
  /** The Version, such as `1.0.0`. */
  version: string
  /** The Revision; 0 for the first Publish of that Version. */
  revision: number
  /** Both written together, as `panda install <name>@<artifact>` takes them: `1.0.0` or `1.0.0_2`. */
  artifact: string
}

/**
 * Describes an Artifact by its Version, its Revision and their written form.
 *
 * Every result that names an Artifact carries these three fields, so that a caller can
 * compare two results field by field and can pass `artifact` straight back to `panda install`.
 *
 * @param version - The Version, such as `1.0.0`.
 * @param revision - The Revision; 0 for the first Publish of that Version.
 *
 * @example
 * ```ts
 * artifactRef('1.0.0', 2) // => { version: '1.0.0', revision: 2, artifact: '1.0.0_2' }
 * ```
 */
export function artifactRef(version: string, revision: number): ArtifactRef {
  return { version, revision, artifact: formatVersion(version, revision) }
}

/**
 * Names the git tag of the GitHub Release that holds one Artifact.
 *
 * The name and the Version are joined by `@`, which neither of them can hold, so the tags
 * of two Packages never read the same (with a hyphen, `notes` at `nightly-1` and
 * `notes-nightly` at `1` would).
 *
 * @returns Such as `rnote@1.0.0_2`.
 */
export function releaseTag(name: string, version: string, revision: number): string {
  return `${name}@${formatVersion(version, revision)}`
}

/**
 * Names the archive file of one Artifact.
 *
 * @returns Such as `rnote-1.0.0_2-arm64.tar.zst`.
 */
export function assetName(name: string, version: string, revision: number, arch: Arch): string {
  return `${name}-${formatVersion(version, revision)}-${arch}.tar.zst`
}

/**
 * Checks a Package name given by a user or derived from a file name.
 *
 * @param name - Candidate name.
 * @returns The same name.
 * @throws PandaError `INVALID_INPUT` when the name is not lower-case words joined by hyphens.
 */
export function assertPackageName(name: string): string {
  if (!NAME_PATTERN.test(name) || name.length > MAX_NAME_LENGTH) {
    throw new PandaError('INVALID_INPUT', `"${name}" is not a valid Package name.`, {
      hint: 'Use lower-case letters, digits and single hyphens, for example "finder-menu".',
    })
  }
  return name
}

/**
 * Checks a Version given with `--version` or read from an App.
 *
 * @param version - Candidate Version.
 * @returns The same Version.
 * @throws PandaError `INVALID_INPUT` when it holds a character a Version cannot have.
 */
export function assertVersion(version: string): string {
  if (
    !VERSION_PATTERN.test(version) ||
    version.includes('..') ||
    version.length > MAX_NAME_LENGTH
  ) {
    throw new PandaError('INVALID_INPUT', `"${version}" is not a valid Version.`, {
      hint: 'Use letters, digits, ".", "+" and "-", for example "1.4.0". Pass one with --version.',
    })
  }
  return version
}

/**
 * Turns the file name of an App or Bin into a Package name.
 *
 * `panda publish` calls this when `--name` is not given.
 *
 * @param fileName - Such as `Finder Menu.app` or `strata`.
 * @returns Such as `finder-menu` or `strata`.
 * @throws PandaError `INVALID_INPUT` when nothing usable is left, for example for `日本語.app`.
 *
 * @example
 * ```ts
 * derivePackageName('Finder Menu.app') // 'finder-menu'
 * ```
 */
export function derivePackageName(fileName: string): string {
  const name = fileName
    .replace(/\.app$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (name === '') {
    throw new PandaError('INVALID_INPUT', `Cannot derive a Package name from "${fileName}".`, {
      hint: 'Pass one with --name.',
    })
  }
  return assertPackageName(name)
}

/**
 * Reads what a user typed after `panda install`.
 *
 * @param spec - `rnote`, `rnote@1.0.0` or `rnote@1.0.0_2`.
 * @returns The Package name, and the Version and Revision when given.
 * @throws PandaError `INVALID_INPUT` when the name, Version or Revision is malformed.
 *
 * @example
 * ```ts
 * parsePackageSpec('rnote@1.0.0_2') // { name: 'rnote', version: '1.0.0', revision: 2 }
 * ```
 */
export function parsePackageSpec(spec: string): PackageSpec {
  const at = spec.indexOf('@')
  // No "@": the latest Artifact of the Package.
  if (at === -1) return { name: assertPackageName(spec) }

  const name = assertPackageName(spec.slice(0, at))
  const wanted = spec.slice(at + 1)
  const underscore = wanted.lastIndexOf('_')
  // No "_": any Revision of that Version, the latest one wins.
  if (underscore === -1) return { name, version: assertVersion(wanted) }

  const revisionText = wanted.slice(underscore + 1)
  if (!/^\d+$/.test(revisionText)) {
    throw new PandaError('INVALID_INPUT', `"${spec}" has no valid Revision after "_".`, {
      hint: 'Write a Package as name@version_revision, for example "tableminus@1.0.0_2".',
    })
  }
  return {
    name,
    version: assertVersion(wanted.slice(0, underscore)),
    revision: Number(revisionText),
  }
}

/**
 * Tells whether an Artifact can run on a Mac of the given architecture.
 *
 * @param arch - The Artifact's architecture.
 * @param host - This Mac's architecture.
 */
function isCompatible(arch: Arch, host: HostArch): boolean {
  return arch === 'universal' || arch === host
}

/**
 * Picks the Artifact to install for a request.
 *
 * The latest Artifact is the one published last, not the one with the highest Version:
 * whatever was published most recently is what the author wants on their Macs.
 * `panda install`, `upgrade` and `outdated` all go through this function.
 *
 * @param manifest - The Package's Manifest.
 * @param request - An optional Version and Revision to narrow the choice.
 * @param host - This Mac's architecture; Artifacts for the other one are skipped.
 * @returns The Artifact published last among those that match and can run here.
 * @throws PandaError `VERSION_NOT_FOUND` when no Artifact matches the request.
 * @throws PandaError `ARCH_MISMATCH` when the matching Artifacts cannot run on this Mac.
 */
export function selectArtifact(
  manifest: Manifest,
  request: { version?: string; revision?: number },
  host: HostArch,
): Artifact {
  const matching = manifest.artifacts.filter(
    (artifact) =>
      (request.version === undefined || artifact.version === request.version) &&
      (request.revision === undefined || artifact.revision === request.revision),
  )
  if (matching.length === 0) {
    throw artifactNotFound(manifest, request.version ?? '', request.revision ?? 0)
  }

  const runnable = matching.filter((artifact) => isCompatible(artifact.arch, host))
  const latest = runnable.at(-1)
  if (latest === undefined) {
    const archs = [...new Set(matching.map((artifact) => artifact.arch))].join(', ')
    throw new PandaError(
      'ARCH_MISMATCH',
      `${manifest.name} is published for ${archs} only; this Mac is ${host}.`,
      {
        hint: `Publish a build for ${host} from a Mac of that kind.`,
      },
    )
  }
  return latest
}

/**
 * Chooses the Revision for a new Artifact of a Version.
 *
 * @param manifest - The Package's Manifest, or `undefined` for a new Package.
 * @param version - The Version being published.
 * @returns 0 for the first Artifact of that Version, otherwise one more than the highest Revision so far.
 */
export function nextRevision(manifest: Manifest | undefined, version: string): number {
  const revisions = (manifest?.artifacts ?? [])
    .filter((artifact) => artifact.version === version)
    .map((artifact) => artifact.revision)
  return revisions.length === 0 ? 0 : Math.max(...revisions) + 1
}

/** Collects any top-level Manifest fields that this version of Pandabrew does not write itself. */
function unknownManifestFields(manifest: Manifest | undefined): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(manifest ?? {}).filter(([key]) => !KNOWN_MANIFEST_KEYS.has(key)),
  )
}

/**
 * Adds a new Artifact to a Package's Manifest, creating the Manifest for a new Package.
 *
 * @param manifest - The current Manifest, or `undefined` for a new Package.
 * @param name - Package name; used only when the Manifest is created.
 * @param description - Replaces the description when given.
 * @param artifact - The Artifact that was just uploaded.
 * @returns A new Manifest; the input is not changed.
 */
export function appendArtifact(
  manifest: Manifest | undefined,
  name: string,
  description: string | undefined,
  artifact: Artifact,
): Manifest {
  const text = description ?? manifest?.description
  return {
    schemaVersion: 1,
    name: manifest?.name ?? name,
    // Keep the key out of the file when there is no description.
    ...(text === undefined || text === '' ? {} : { description: text }),
    artifacts: [...(manifest?.artifacts ?? []), artifact],
    ...unknownManifestFields(manifest),
  }
}

/**
 * Removes one exact Artifact from a Package's Manifest, preserving unknown top-level fields.
 *
 * Used by `panda unpublish` when removing a single Artifact instead of an entire Package.
 * Returns `remaining: undefined` when removing the sole Artifact, because a Manifest must
 * always contain at least one Artifact.
 *
 * @param manifest - The current Manifest.
 * @param target - Exact Version and Revision to remove.
 * @returns The matched Artifact and the updated Manifest, or `undefined` when none remain.
 * @throws PandaError `VERSION_NOT_FOUND` when no Artifact matches `target`.
 */
export function removeArtifact(
  manifest: Manifest,
  target: { version: string; revision: number },
): { removed: Artifact; remaining: Manifest | undefined } {
  const index = manifest.artifacts.findIndex(
    (artifact) => artifact.version === target.version && artifact.revision === target.revision,
  )
  if (index === -1) throw artifactNotFound(manifest, target.version, target.revision)
  const removed = manifest.artifacts[index]!
  const remainingArtifacts = manifest.artifacts.filter((_artifact, current) => current !== index)
  if (remainingArtifacts.length === 0) return { removed, remaining: undefined }
  return {
    removed,
    remaining: {
      schemaVersion: 1,
      name: manifest.name,
      ...(manifest.description === undefined || manifest.description === ''
        ? {}
        : { description: manifest.description }),
      artifacts: remainingArtifacts,
      ...unknownManifestFields(manifest),
    },
  }
}

/**
 * Parses and validates a Manifest file read from a Registry.
 *
 * @param text - The file's content.
 * @param name - The Package name the file was read for; it has to match the Manifest's own name.
 * @returns The Manifest.
 * @throws PandaError `INVALID_MANIFEST` when the file is not JSON, breaks the schema or names another Package.
 */
export function parseManifest(text: string, name: string): Manifest {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new PandaError('INVALID_MANIFEST', `The Manifest of ${name} is not valid JSON.`)
  }
  const parsed = ManifestSchema.safeParse(json)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue === undefined ? '' : ` (${issue.path.join('.')}: ${issue.message})`
    throw new PandaError('INVALID_MANIFEST', `The Manifest of ${name} is not valid${where}.`, {
      hint: 'It may have been written by a newer Pandabrew. Run `panda --update`.',
    })
  }
  if (parsed.data.name !== name) {
    throw new PandaError(
      'INVALID_MANIFEST',
      `The Manifest of ${name} describes "${parsed.data.name}".`,
    )
  }
  return parsed.data
}

/** Builds the error when a Manifest does not hold the requested Version/Revision. */
function artifactNotFound(manifest: Manifest, version: string, revision: number): PandaError {
  const wanted = formatVersion(version, revision)
  const published = manifest.artifacts.map((artifact) =>
    formatVersion(artifact.version, artifact.revision),
  )
  return new PandaError('VERSION_NOT_FOUND', `${manifest.name} has no Artifact ${wanted}.`, {
    hint: `Published: ${published.slice(-8).join(', ')}.`,
  })
}

/**
 * Turns a Manifest into the text that is committed to the Registry.
 *
 * @param manifest - The Manifest.
 * @returns Indented JSON with a trailing newline, so diffs in the Registry stay readable.
 */
export function serializeManifest(manifest: Manifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`
}

import { expect, test } from 'vite-plus/test'

import { PandaError } from '../../core/errors.ts'
import {
  appendArtifact,
  assetName,
  derivePackageName,
  formatVersion,
  nextRevision,
  parseManifest,
  parsePackageSpec,
  releaseTag,
  removeArtifact,
  selectArtifact,
  serializeManifest,
} from './manifest.ts'
import type { Artifact, Manifest } from './manifest.ts'

/** An Artifact of the `rnote` Package with only the fields a test cares about changed. */
function artifact(overrides: Partial<Artifact>): Artifact {
  return {
    version: '1.0.0',
    revision: 0,
    arch: 'arm64',
    publishedAt: '2026-12-01T00:00:00.000Z',
    digest: 'sha256:aaaa',
    apps: ['Rnote.app'],
    bins: [],
    asset: {
      id: 1,
      name: 'rnote-1.0.0-arm64.tar.zst',
      size: 10,
      sha256: 'a'.repeat(64),
      tag: 'rnote@1.0.0',
    },
    ...overrides,
  }
}

function manifest(artifacts: Artifact[]): Manifest {
  return { schemaVersion: 1, name: 'rnote', artifacts }
}

/** Runs `action` and returns the PandaError it throws, failing the test when it does not throw one. */
function pandaErrorOf(action: () => unknown): PandaError {
  try {
    action()
  } catch (error) {
    if (error instanceof PandaError) return error
    throw error
  }
  throw new Error('expected a PandaError')
}

test('shows the first Publish of a Version without a Revision', () => {
  // Arrange
  const revision = 0

  // Act
  const shown = formatVersion('1.0.0', revision)

  // Assert
  expect(shown).toBe('1.0.0')
})

test('shows a republished Version with its Revision after an underscore', () => {
  // Arrange
  const revision = 2

  // Act
  const shown = formatVersion('1.0.0', revision)

  // Assert
  expect(shown).toBe('1.0.0_2')
})

test('names the release tag and the archive of an Artifact after Package, Version, Revision and architecture', () => {
  // Arrange
  const name = 'rnote'

  // Act
  const tag = releaseTag(name, '1.0.0', 2)
  const archive = assetName(name, '1.0.0', 2, 'arm64')

  // Assert
  expect(tag).toBe('rnote@1.0.0_2')
  expect(archive).toBe('rnote-1.0.0_2-arm64.tar.zst')
})

test('derives the Package name of an App whose name has spaces and capitals', () => {
  // Arrange
  const fileName = 'Finder Menu.app'

  // Act
  const name = derivePackageName(fileName)

  // Assert
  expect(name).toBe('finder-menu')
})

test('derives the Package name of a Bin from its file name', () => {
  // Arrange
  const fileName = 'strata_cli'

  // Act
  const name = derivePackageName(fileName)

  // Assert
  expect(name).toBe('strata-cli')
})

test('asks for --name when an App name has no letters or digits to build a Package name from', () => {
  // Arrange
  const fileName = '日本語.app'

  // Act
  const error = pandaErrorOf(() => derivePackageName(fileName))

  // Assert
  expect(error.code).toBe('INVALID_INPUT')
  expect(error.hint).toBe('Pass one with --name.')
})

test('reads a bare Package name as a request for the latest Artifact', () => {
  // Arrange
  const typed = 'rnote'

  // Act
  const spec = parsePackageSpec(typed)

  // Assert
  expect(spec).toEqual({ name: 'rnote' })
})

test('reads name@version as a request for any Revision of that Version', () => {
  // Arrange
  const typed = 'rnote@1.0.0'

  // Act
  const spec = parsePackageSpec(typed)

  // Assert
  expect(spec).toEqual({ name: 'rnote', version: '1.0.0' })
})

test('reads name@version_revision as a request for one exact Artifact', () => {
  // Arrange
  const typed = 'rnote@1.0.0_2'

  // Act
  const spec = parsePackageSpec(typed)

  // Assert
  expect(spec).toEqual({ name: 'rnote', version: '1.0.0', revision: 2 })
})

test('rejects a Package name with capitals instead of looking it up', () => {
  // Arrange
  const typed = 'Rnote'

  // Act
  const error = pandaErrorOf(() => parsePackageSpec(typed))

  // Assert
  expect(error.code).toBe('INVALID_INPUT')
  expect(error.message).toBe('"Rnote" is not a valid Package name.')
})

test('rejects a Revision that is not a number', () => {
  // Arrange
  const typed = 'rnote@1.0.0_beta'

  // Act
  const error = pandaErrorOf(() => parsePackageSpec(typed))

  // Assert
  expect(error.code).toBe('INVALID_INPUT')
  expect(error.message).toBe('"rnote@1.0.0_beta" has no valid Revision after "_".')
})

test('installs the Artifact published last, even when an earlier one has a higher Version', () => {
  // Arrange
  const packageManifest = manifest([
    artifact({ version: '2.0.0', revision: 0 }),
    artifact({ version: '1.9.0', revision: 0 }),
  ])

  // Act
  const chosen = selectArtifact(packageManifest, {}, 'arm64')

  // Assert
  expect(chosen.version).toBe('1.9.0')
})

test('installs the latest Revision when only a Version is asked for', () => {
  // Arrange
  const packageManifest = manifest([
    artifact({ version: '1.0.0', revision: 0 }),
    artifact({ version: '1.0.0', revision: 1 }),
    artifact({ version: '1.1.0', revision: 0 }),
  ])

  // Act
  const chosen = selectArtifact(packageManifest, { version: '1.0.0' }, 'arm64')

  // Assert
  expect(chosen.revision).toBe(1)
})

test('skips an Artifact built for the other architecture and installs the latest one that runs here', () => {
  // Arrange
  const packageManifest = manifest([
    artifact({ version: '1.0.0', arch: 'arm64' }),
    artifact({ version: '1.1.0', arch: 'x64' }),
  ])

  // Act
  const chosen = selectArtifact(packageManifest, {}, 'arm64')

  // Assert
  expect(chosen.version).toBe('1.0.0')
})

test('installs a universal Artifact on an Intel Mac', () => {
  // Arrange
  const packageManifest = manifest([artifact({ version: '1.0.0', arch: 'universal' })])

  // Act
  const chosen = selectArtifact(packageManifest, {}, 'x64')

  // Assert
  expect(chosen.arch).toBe('universal')
})

test('refuses to install when every Artifact is built for the other architecture', () => {
  // Arrange
  const packageManifest = manifest([artifact({ arch: 'arm64' })])

  // Act
  const error = pandaErrorOf(() => selectArtifact(packageManifest, {}, 'x64'))

  // Assert
  expect(error.code).toBe('ARCH_MISMATCH')
  expect(error.message).toBe('rnote is published for arm64 only; this Mac is x64.')
})

test('lists the published Versions when the requested one does not exist', () => {
  // Arrange
  const packageManifest = manifest([
    artifact({ version: '1.0.0', revision: 0 }),
    artifact({ version: '1.0.0', revision: 1 }),
  ])

  // Act
  const error = pandaErrorOf(() => selectArtifact(packageManifest, { version: '3.0.0' }, 'arm64'))

  // Assert
  expect(error.code).toBe('VERSION_NOT_FOUND')
  expect(error.message).toBe('rnote has no Artifact 3.0.0.')
  expect(error.hint).toBe('Published: 1.0.0, 1.0.0_1.')
})

test('gives the first Artifact of a Version Revision 0', () => {
  // Arrange
  const packageManifest = manifest([artifact({ version: '1.0.0', revision: 3 })])

  // Act
  const revision = nextRevision(packageManifest, '1.1.0')

  // Assert
  expect(revision).toBe(0)
})

test('gives a republished Version the Revision after the highest one so far', () => {
  // Arrange
  const packageManifest = manifest([
    artifact({ version: '1.0.0', revision: 0 }),
    artifact({ version: '1.0.0', revision: 4 }),
  ])

  // Act
  const revision = nextRevision(packageManifest, '1.0.0')

  // Assert
  expect(revision).toBe(5)
})

test('gives the first Artifact of a new Package Revision 0', () => {
  // Arrange
  const noManifestYet = undefined

  // Act
  const revision = nextRevision(noManifestYet, '1.0.0')

  // Assert
  expect(revision).toBe(0)
})

test('creates the Manifest of a new Package from its first Artifact', () => {
  // Arrange
  const first = artifact({ version: '1.0.0' })

  // Act
  const created = appendArtifact(undefined, 'rnote', 'Local Markdown notes', first)

  // Assert
  expect(created).toEqual({
    schemaVersion: 1,
    name: 'rnote',
    description: 'Local Markdown notes',
    artifacts: [first],
  })
})

test('keeps the description of a Package when a Publish gives none', () => {
  // Arrange
  const existing: Manifest = {
    ...manifest([artifact({ version: '1.0.0' })]),
    description: 'Local Markdown notes',
  }
  const second = artifact({ version: '1.1.0' })

  // Act
  const updated = appendArtifact(existing, 'rnote', undefined, second)

  // Assert
  expect(updated.description).toBe('Local Markdown notes')
  expect(updated.artifacts.map((entry) => entry.version)).toEqual(['1.0.0', '1.1.0'])
})

test('reads back a Manifest exactly as it was written to the Registry', () => {
  // Arrange
  const written = manifest([artifact({ version: '1.0.0' })])

  // Act
  const read = parseManifest(serializeManifest(written), 'rnote')

  // Assert
  expect(read).toEqual(written)
})

test('rejects a Manifest file that is not JSON', () => {
  // Arrange
  const text = '<html>Not Found</html>'

  // Act
  const error = pandaErrorOf(() => parseManifest(text, 'rnote'))

  // Assert
  expect(error.code).toBe('INVALID_MANIFEST')
  expect(error.message).toBe('The Manifest of rnote is not valid JSON.')
})

test('rejects a Manifest written with a schema this version does not know', () => {
  // Arrange
  const text = JSON.stringify({ schemaVersion: 2, name: 'rnote', artifacts: [artifact({})] })

  // Act
  const error = pandaErrorOf(() => parseManifest(text, 'rnote'))

  // Assert
  expect(error.code).toBe('INVALID_MANIFEST')
  expect(error.hint).toBe('It may have been written by a newer Pandabrew. Run `panda --update`.')
})

test('rejects a Manifest stored under the name of another Package', () => {
  // Arrange
  const text = serializeManifest({ ...manifest([artifact({})]), name: 'strata' })

  // Act
  const error = pandaErrorOf(() => parseManifest(text, 'rnote'))

  // Assert
  expect(error.code).toBe('INVALID_MANIFEST')
  expect(error.message).toBe('The Manifest of rnote describes "strata".')
})

test('rejects a Manifest whose App name would be written outside the application folder', () => {
  // Arrange
  const text = JSON.stringify({
    schemaVersion: 1,
    name: 'rnote',
    artifacts: [artifact({ apps: ['../../Library/LaunchAgents/evil.app'] })],
  })

  // Act
  const error = pandaErrorOf(() => parseManifest(text, 'rnote'))

  // Assert
  expect(error.code).toBe('INVALID_MANIFEST')
})

test('rejects a Manifest whose Bin name is a hidden file', () => {
  // Arrange
  const text = JSON.stringify({
    schemaVersion: 1,
    name: 'rnote',
    artifacts: [artifact({ bins: ['.zshrc'] })],
  })

  // Act
  const error = pandaErrorOf(() => parseManifest(text, 'rnote'))

  // Assert
  expect(error.code).toBe('INVALID_MANIFEST')
})

test('rejects a Manifest whose archive name would be downloaded outside the work folder', () => {
  // Arrange
  const broken = artifact({})
  broken.asset.name = '../../../.zshrc'
  const text = JSON.stringify({ schemaVersion: 1, name: 'rnote', artifacts: [broken] })

  // Act
  const error = pandaErrorOf(() => parseManifest(text, 'rnote'))

  // Assert
  expect(error.code).toBe('INVALID_MANIFEST')
})

test('keeps the fields of a Manifest that this version does not know through a Publish', () => {
  // Arrange
  const text = JSON.stringify({
    schemaVersion: 1,
    name: 'rnote',
    homepage: 'https://example.com/rnote',
    artifacts: [{ ...artifact({}), notarized: true }],
  })

  // Act
  const next = appendArtifact(
    parseManifest(text, 'rnote'),
    'rnote',
    undefined,
    artifact({ revision: 1 }),
  )
  const written = JSON.parse(serializeManifest(next)) as {
    homepage: string
    artifacts: { notarized?: boolean; revision: number }[]
  }

  // Assert
  expect(written.homepage).toBe('https://example.com/rnote')
  expect(written.artifacts.map((entry) => [entry.revision, entry.notarized])).toEqual([
    [0, true],
    [1, undefined],
  ])
})

test('keeps a field inside asset that this version does not know through a Publish', () => {
  // Arrange
  const known = artifact({})
  const text = JSON.stringify({
    schemaVersion: 1,
    name: 'rnote',
    artifacts: [
      { ...known, asset: { ...known.asset, mirror: 'https://example.com/rnote.tar.zst' } },
    ],
  })

  // Act
  const next = appendArtifact(
    parseManifest(text, 'rnote'),
    'rnote',
    undefined,
    artifact({ revision: 1 }),
  )
  const written = JSON.parse(serializeManifest(next)) as {
    artifacts: { asset: { mirror?: string } }[]
  }

  // Assert
  expect(written.artifacts[0]?.asset.mirror).toBe('https://example.com/rnote.tar.zst')
})

test('removes only the exact Version and Revision from a Manifest', () => {
  // Arrange
  const first = artifact({ version: '1.0.0', revision: 0 })
  const second = artifact({ version: '1.0.0', revision: 1 })
  const packageManifest = manifest([first, second])

  // Act
  const result = removeArtifact(packageManifest, { version: '1.0.0', revision: 0 })

  // Assert
  expect(result.removed).toEqual(first)
  expect(result.remaining?.artifacts).toEqual([second])
})

test('returns undefined as the remaining Manifest when the sole Artifact is removed', () => {
  // Arrange
  const only = artifact({ version: '1.0.0', revision: 0 })
  const packageManifest = manifest([only])

  // Act
  const result = removeArtifact(packageManifest, { version: '1.0.0', revision: 0 })

  // Assert
  expect(result.removed).toEqual(only)
  expect(result.remaining).toBe(undefined)
})

test('keeps unknown top-level Manifest fields when removing one Artifact', () => {
  // Arrange
  const text = JSON.stringify({
    schemaVersion: 1,
    name: 'rnote',
    description: 'Local notes',
    homepage: 'https://example.com/rnote',
    artifacts: [artifact({ revision: 0 }), artifact({ revision: 1 })],
  })

  // Act
  const { remaining } = removeArtifact(parseManifest(text, 'rnote'), {
    version: '1.0.0',
    revision: 0,
  })
  const written = JSON.parse(serializeManifest(remaining!)) as {
    description: string
    homepage: string
    artifacts: { revision: number }[]
  }

  // Assert
  expect(written.description).toBe('Local notes')
  expect(written.homepage).toBe('https://example.com/rnote')
  expect(written.artifacts.map((entry) => entry.revision)).toEqual([1])
})

test('lists published Artifacts in the hint when removing a Revision that does not exist', () => {
  // Arrange
  const packageManifest = manifest([artifact({ version: '1.0.0', revision: 1 })])

  // Act
  const error = pandaErrorOf(() =>
    removeArtifact(packageManifest, { version: '1.0.0', revision: 0 }),
  )

  // Assert
  expect(error.code).toBe('VERSION_NOT_FOUND')
  expect(error.message).toBe('rnote has no Artifact 1.0.0.')
  expect(error.hint).toBe('Published: 1.0.0_1.')
})

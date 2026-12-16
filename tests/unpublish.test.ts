import { writeFile } from 'node:fs/promises'
import path from 'node:path'

import { expect, test } from 'vite-plus/test'

import { pathExists } from '../src/core/fs.ts'
import { installPackage } from '../src/features/install/install.ts'
import { unpublishPackage } from '../src/features/publish/unpublish.ts'
import { parsePackageSpec } from '../src/features/registry/manifest.ts'
import { pandaErrorOf } from './support/errors.ts'
import { makeApp } from './support/fixtures.ts'
import { REGISTRY, createWorld, fakePrompter } from './support/world.ts'

test('removes a whole Package, deleting its Manifest, every Release and every git tag', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'rebuilt\n')
  await world.publish([app])

  // Act
  const outcome = await world.unpublish('hello')

  // Assert
  expect(outcome).toMatchObject({
    name: 'hello',
    registry: REGISTRY,
    status: 'unpublished',
    packageRemoved: true,
    remaining: 0,
    warnings: [],
    installedLocally: false,
    installedAffected: false,
  })
  expect(outcome.removed.map((entry) => entry.artifact)).toEqual(['1.0.0', '1.0.0_1'])
  expect(world.manifest('hello')).toBe(undefined)
  expect(world.repo.releases).toEqual([])
  expect([...world.repo.tags]).toEqual([])
  expect(world.repo.commits.at(-1)).toBe('Unpublish hello')
})

test('removes only revision 0 when name@version is given, leaving higher Revisions intact', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'rebuilt\n')
  await world.publish([app])

  // Act
  const outcome = await world.unpublish('hello@1.0.0')

  // Assert
  expect(outcome.packageRemoved).toBe(false)
  expect(outcome.remaining).toBe(1)
  expect(outcome.removed.map((entry) => entry.artifact)).toEqual(['1.0.0'])
  expect(world.manifest('hello')?.artifacts.map((entry) => entry.revision)).toEqual([1])
  expect(world.repo.releases.map((release) => release.tag)).toEqual(['hello@1.0.0_1'])
  expect([...world.repo.tags]).toEqual(['hello@1.0.0_1'])
  expect(world.repo.commits.at(-1)).toBe('Unpublish hello 1.0.0')
})

test('removes one exact Revision when name@version_revision is given', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'rebuilt\n')
  await world.publish([app])

  // Act
  const outcome = await world.unpublish('hello@1.0.0_1')

  // Assert
  expect(outcome.packageRemoved).toBe(false)
  expect(outcome.remaining).toBe(1)
  expect(outcome.removed.map((entry) => entry.artifact)).toEqual(['1.0.0_1'])
  expect(world.manifest('hello')?.artifacts.map((entry) => entry.revision)).toEqual([0])
  expect(world.repo.releases.map((release) => release.tag)).toEqual(['hello@1.0.0'])
  expect([...world.repo.tags]).toEqual(['hello@1.0.0'])
})

test('deletes the Manifest file when the last remaining Artifact is unpublished by Version', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])

  // Act
  const outcome = await world.unpublish('hello@1.0.0')

  // Assert
  expect(outcome.packageRemoved).toBe(true)
  expect(outcome.remaining).toBe(0)
  expect(world.manifest('hello')).toBe(undefined)
  expect(world.repo.releases).toEqual([])
  expect([...world.repo.tags]).toEqual([])
})

test('cleans up legacy hyphen-separated Release tags recorded in asset.tag', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  const legacyTag = 'hello-1.0.0'
  const release = world.repo.releases[0]!
  release.tag = legacyTag
  world.repo.tags.clear()
  world.repo.tags.add(legacyTag)
  const manifestText = world.repo.files
    .get('packages/hello.json')!
    .replace('hello@1.0.0', legacyTag)
  world.repo.files.set('packages/hello.json', manifestText)

  // Act
  const outcome = await world.unpublish('hello')

  // Assert
  expect(outcome.warnings).toEqual([])
  expect(outcome.removed[0]?.tag).toBe(legacyTag)
  expect(world.manifest('hello')).toBe(undefined)
  expect(world.repo.releases).toEqual([])
  expect([...world.repo.tags]).toEqual([])
})

test('deletes the Manifest before touching Releases, keeping Releases intact if Manifest commit fails', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  world.github.failNext(
    { method: 'DELETE', path: /\/contents\/packages\/hello\.json$/ },
    500,
    'boom',
  )

  // Act
  const failed = await pandaErrorOf(world.unpublish('hello'))
  const releasesAfterFailure = world.repo.releases.map((release) => release.tag)
  const before = world.github.requests.length
  await world.unpublish('hello')
  const ops = world.github.requests
    .slice(before)
    .map((request) => `${request.method} ${request.path}`)

  // Assert
  expect(failed.code).toBe('GITHUB_ERROR')
  expect(releasesAfterFailure).toEqual(['hello@1.0.0'])
  const manifestDeleteIndex = ops.findIndex(
    (op) => op.startsWith('DELETE /repos/') && op.endsWith('/contents/packages/hello.json'),
  )
  const releaseDeleteIndex = ops.findIndex(
    (op) => op.startsWith('DELETE /repos/') && /\/releases\/\d+$/.test(op),
  )
  expect(manifestDeleteIndex).toBeGreaterThan(-1)
  expect(releaseDeleteIndex).toBeGreaterThan(manifestDeleteIndex)
})

test('retries a single-Artifact Manifest PUT on 409 CONFLICT when another Artifact was published concurrently', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'v2\n')
  await world.publish([app], { version: '1.1.0' })
  // Inject a concurrent 1.2.0 publish right before the Manifest PUT runs.
  const other = await createWorld()
  const app3 = await makeApp(other.buildDir, 'Hello.app', { version: '1.2.0' })
  await other.publish([app3])
  world.github.beforeNext({ method: 'PUT', path: /\/contents\/packages\/hello\.json$/ }, () => {
    const current = JSON.parse(world.repo.files.get('packages/hello.json')!) as {
      artifacts: unknown[]
    }
    const extra = JSON.parse(other.repo.files.get('packages/hello.json')!) as {
      artifacts: unknown[]
    }
    current.artifacts.push(extra.artifacts[0])
    world.repo.files.set('packages/hello.json', `${JSON.stringify(current, null, 2)}\n`)
  })

  // Act
  const outcome = await world.unpublish('hello@1.0.0')

  // Assert
  expect(outcome.status).toBe('unpublished')
  expect(outcome.remaining).toBe(2)
  expect(world.manifest('hello')?.artifacts.map((entry) => entry.version)).toEqual([
    '1.1.0',
    '1.2.0',
  ])
})

test('refuses to retry a whole-Package DELETE on 409 CONFLICT so unapproved concurrent Publishes survive', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  world.github.beforeNext({ method: 'DELETE', path: /\/contents\/packages\/hello\.json$/ }, () => {
    const current = JSON.parse(world.repo.files.get('packages/hello.json')!) as {
      artifacts: { version: string; revision: number }[]
    }
    current.artifacts.push({ ...current.artifacts[0]!, version: '2.0.0', revision: 0 })
    world.repo.files.set('packages/hello.json', `${JSON.stringify(current, null, 2)}\n`)
  })

  // Act
  const error = await pandaErrorOf(world.unpublish('hello'))

  // Assert
  expect(error.code).toBe('CONFLICT')
  expect(error.hint).toBe('Run the command again.')
  expect(world.manifest('hello')?.artifacts.map((entry) => entry.version)).toEqual([
    '1.0.0',
    '2.0.0',
  ])
  expect(world.repo.releases.map((release) => release.tag)).toEqual(['hello@1.0.0'])
})

test('refuses to delete a replaced Artifact whose asset id changed before a single-Artifact retry', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'v2\n')
  await world.publish([app], { version: '1.1.0' })
  world.github.beforeNext({ method: 'PUT', path: /\/contents\/packages\/hello\.json$/ }, () => {
    const current = JSON.parse(world.repo.files.get('packages/hello.json')!) as {
      artifacts: { asset: { id: number } }[]
    }
    // Simulate hello@1.0.0 being unpublished and republished with a new asset id.
    current.artifacts[0]!.asset.id = 999_999
    world.repo.files.set('packages/hello.json', `${JSON.stringify(current, null, 2)}\n`)
  })

  // Act
  const error = await pandaErrorOf(world.unpublish('hello@1.0.0'))

  // Assert
  expect(error.code).toBe('CONFLICT')
  expect(error.message).toBe(
    `hello 1.0.0 was replaced in ${REGISTRY} while it was being unpublished.`,
  )
  expect(world.manifest('hello')?.artifacts).toHaveLength(2)
})

test('skips tag deletion and records a warning when Release deletion fails after the Manifest commit', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  world.github.failNext(
    { method: 'DELETE', path: /\/releases\/\d+$/ },
    500,
    'release delete failed',
  )

  // Act
  const outcome = await world.unpublish('hello')

  // Assert
  expect(outcome.status).toBe('unpublished')
  expect(outcome.packageRemoved).toBe(true)
  expect(world.manifest('hello')).toBe(undefined)
  expect(outcome.warnings).toHaveLength(1)
  expect(outcome.warnings[0]).toContain('Could not clean up Release "hello@1.0.0"')
  // Tag must stay when Release deletion failed so GitHub does not turn the Release into an untagged draft.
  expect([...world.repo.tags]).toEqual(['hello@1.0.0'])
})

test('leaves a Release and tag untouched with a warning when the Release holds unexpected assets', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  world.repo.releases[0]!.assets.push({ id: 777_777, name: 'extra.zip', content: Buffer.from('x') })

  // Act
  const outcome = await world.unpublish('hello')

  // Assert
  expect(world.manifest('hello')).toBe(undefined)
  expect(outcome.warnings).toEqual([
    'Release "hello@1.0.0" holds different assets than expected; left untouched.',
  ])
  expect(world.repo.releases).toHaveLength(1)
  expect([...world.repo.tags]).toEqual(['hello@1.0.0'])
})

test('reports what a dry run would remove without prompting or mutating the Registry', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])

  // Act
  const outcome = await unpublishPackage(world.unpublishContext(), parsePackageSpec('hello'), {
    dryRun: true,
    force: false,
  })

  // Assert
  expect(outcome.status).toBe('dry-run')
  expect(outcome.packageRemoved).toBe(true)
  expect(outcome.removed.map((entry) => entry.artifact)).toEqual(['1.0.0'])
  expect(world.manifest('hello')).not.toBe(undefined)
  expect(world.repo.releases).toHaveLength(1)
})

test('refuses to unpublish without --force when nobody can answer a prompt', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })])

  // Act
  const error = await pandaErrorOf(
    unpublishPackage(world.unpublishContext(), parsePackageSpec('hello'), {
      dryRun: false,
      force: false,
    }),
  )

  // Assert
  expect(error.code).toBe('NEEDS_FORCE')
  expect(error.hint).toBe(
    'Run the command again with --force to go ahead, or inspect first with --dry-run.',
  )
  expect(world.manifest('hello')).not.toBe(undefined)
})

test('cancels and changes nothing when the user answers no to the unpublish prompt', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })])
  const prompter = fakePrompter(false)

  // Act
  const error = await pandaErrorOf(
    unpublishPackage(world.unpublishContext({ prompter }), parsePackageSpec('hello'), {
      dryRun: false,
      force: false,
    }),
  )

  // Assert
  expect(error.code).toBe('CANCELLED')
  expect(prompter.asked).toEqual([
    `Unpublish hello (1 Artifact) from ${REGISTRY}? This permanently deletes its Manifest and Release and cannot be undone.`,
  ])
  expect(world.manifest('hello')).not.toBe(undefined)
})

test('proceeds when the user answers yes to the unpublish prompt', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })])
  const prompter = fakePrompter(true)

  // Act
  const outcome = await unpublishPackage(
    world.unpublishContext({ prompter }),
    parsePackageSpec('hello@1.0.0'),
    { dryRun: false, force: false },
  )

  // Assert
  expect(outcome.status).toBe('unpublished')
  expect(prompter.asked).toEqual([
    `Unpublish hello 1.0.0 (the last Artifact, removing the Package) from ${REGISTRY}? This permanently deletes its Manifest and Release and cannot be undone.`,
  ])
  expect(world.manifest('hello')).toBe(undefined)
})

test('leaves local Apps and Receipts untouched and reports installedLocally and installedAffected accurately', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'rebuilt\n')
  await world.publish([app])
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })

  // Act — remove older 1.0.0 (not installed) then remove 1.0.0_1 (installed, last Artifact)
  const older = await world.unpublish('hello@1.0.0')
  const current = await world.unpublish('hello@1.0.0_1')

  // Assert
  expect(older.installedLocally).toBe(true)
  expect(older.installedAffected).toBe(false)
  expect(current.installedLocally).toBe(true)
  expect(current.installedAffected).toBe(true)
  expect(await pathExists(path.join(world.paths.appDir, 'Hello.app'))).toBe(true)
  expect(await world.receipts.read('hello')).toMatchObject({ name: 'hello', revision: 1 })
})

test('reports PACKAGE_NOT_FOUND when unpublishing a Package that does not exist', async () => {
  // Arrange
  const world = await createWorld()

  // Act
  const error = await pandaErrorOf(world.unpublish('missing'))

  // Assert
  expect(error.code).toBe('PACKAGE_NOT_FOUND')
  expect(error.hint).toBe('See what it has with `panda search`.')
})

test('reports GITHUB_ERROR with a write-permission hint when unpublishing with a read-only token', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })])
  world.repo.push = false

  // Act
  const error = await pandaErrorOf(world.unpublish('hello'))

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(error.hint).toBe('The token may lack the "repo" scope, or write access to the Registry.')
  expect(world.manifest('hello')).not.toBe(undefined)
})

test('reports VERSION_NOT_FOUND before prompting when the targeted Artifact does not exist', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })])

  // Act
  const error = await pandaErrorOf(world.unpublish('hello@2.0.0', { force: false }))

  // Assert
  expect(error.code).toBe('VERSION_NOT_FOUND')
  expect(error.hint).toBe('Published: 1.0.0.')
  expect(world.manifest('hello')).not.toBe(undefined)
})

test('cleans up an orphaned git tag without warnings when its Release was already deleted by hand', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })])
  world.repo.releases.length = 0

  // Act
  const outcome = await world.unpublish('hello')

  // Assert
  expect(outcome.warnings).toEqual([])
  expect(world.manifest('hello')).toBe(undefined)
  expect([...world.repo.tags]).toEqual([])
})

test('refuses to delete a Release or tag whose prefix belongs to a different Package', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeApp(world.buildDir, 'Other.app', { version: '1.0.0' })])
  await world.publish([await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })])
  const otherArtifact = world.manifest('other')!.artifacts[0]!
  const helloManifest = world.manifest('hello')!
  helloManifest.artifacts[0]!.asset.tag = otherArtifact.asset.tag
  helloManifest.artifacts[0]!.asset.id = otherArtifact.asset.id
  world.repo.files.set('packages/hello.json', `${JSON.stringify(helloManifest, null, 2)}\n`)

  // Act
  const outcome = await world.unpublish('hello')

  // Assert
  expect(outcome.warnings).toEqual([
    'Tag "other@1.0.0" does not belong to Package "hello"; left untouched.',
  ])
  expect(world.repo.releases.map((release) => release.tag)).toContain('other@1.0.0')
  expect(world.repo.tags.has('other@1.0.0')).toBe(true)
})

test('reconciles a dropped 502 response after Manifest deletion and still cleans up the Release', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })])
  world.github.failAfterNext(
    { method: 'DELETE', path: /\/contents\/packages\/hello\.json$/ },
    502,
    'Bad Gateway',
  )

  // Act
  const outcome = await world.unpublish('hello')

  // Assert
  expect(outcome.packageRemoved).toBe(true)
  expect(outcome.warnings).toEqual([])
  expect(world.manifest('hello')).toBe(undefined)
  expect(world.repo.releases).toEqual([])
  expect([...world.repo.tags]).toEqual([])
})

test('reports PACKAGE_NOT_FOUND when the Manifest disappears before a whole-Package DELETE lands', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })])
  world.github.beforeNext({ method: 'DELETE', path: /\/contents\/packages\/hello\.json$/ }, () => {
    world.repo.files.delete('packages/hello.json')
  })

  // Act
  const error = await pandaErrorOf(world.unpublish('hello'))

  // Assert
  expect(error.code).toBe('PACKAGE_NOT_FOUND')
})

test('refuses to silently widen a single-Artifact retry into deleting the whole Package', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'rebuilt\n')
  await world.publish([app])
  // Between planning removal of 1.0.0 and committing PUT, another Mac removes 1.0.0_1 so 1.0.0 is now the last Artifact.
  world.github.beforeNext({ method: 'PUT', path: /\/contents\/packages\/hello\.json$/ }, () => {
    const manifest = world.manifest('hello')!
    manifest.artifacts = manifest.artifacts.filter((entry) => entry.revision === 0)
    world.repo.files.set('packages/hello.json', `${JSON.stringify(manifest, null, 2)}\n`)
  })

  // Act
  const error = await pandaErrorOf(world.unpublish('hello@1.0.0'))

  // Assert
  expect(error.code).toBe('CONFLICT')
  expect(world.manifest('hello')?.artifacts.map((entry) => entry.revision)).toEqual([0])
})

test('leaves the git tag alone with a warning when a replacement Release attaches before tag cleanup', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })])
  world.github.beforeNext({ method: 'DELETE', path: /\/releases\/\d+$/ }, () => {
    // Re-attach a new Release on the same tag right after the old Release is deleted.
    world.github.beforeNext({ method: 'GET', path: /\/releases\/tags\/hello@1\.0\.0$/ }, () => {
      world.repo.releases.push({
        id: 999,
        tag: 'hello@1.0.0',
        name: 'hello 1.0.0',
        body: '',
        assets: [],
      })
    })
  })

  // Act
  const outcome = await world.unpublish('hello')

  // Assert
  expect(outcome.warnings).toEqual([
    'A new Release now uses tag "hello@1.0.0"; tag left untouched.',
  ])
  expect(world.repo.tags.has('hello@1.0.0')).toBe(true)
})

test('does not flag a local Receipt from a different Registry as installedLocally or installedAffected', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })])
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const receipt = (await world.receipts.read('hello'))!
  await world.receipts.write({ ...receipt, registry: 'someone-else/other-registry' })

  // Act
  const outcome = await world.unpublish('hello')

  // Assert
  expect(outcome.installedLocally).toBe(false)
  expect(outcome.installedAffected).toBe(false)
})

test('refuses to delete a sibling Package tag whose name starts with this Package plus a hyphen', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeApp(world.buildDir, 'Tools.app', { version: '1.0.0' })], {
    name: 'hello-tools',
  })
  await world.publish([await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })], {
    name: 'hello',
  })
  const siblingArtifact = world.manifest('hello-tools')!.artifacts[0]!
  const helloManifest = world.manifest('hello')!
  helloManifest.artifacts[0]!.asset.tag = siblingArtifact.asset.tag
  helloManifest.artifacts[0]!.asset.id = siblingArtifact.asset.id
  world.repo.files.set('packages/hello.json', `${JSON.stringify(helloManifest, null, 2)}\n`)
  // Also drop the sibling Release to prove the bare tag is not deleted either.
  world.repo.releases = world.repo.releases.filter((release) => release.tag !== 'hello-tools@1.0.0')

  // Act
  const outcome = await world.unpublish('hello')

  // Assert
  expect(outcome.warnings).toEqual([
    'Tag "hello-tools@1.0.0" does not belong to Package "hello"; left untouched.',
  ])
  expect(world.repo.tags.has('hello-tools@1.0.0')).toBe(true)
})

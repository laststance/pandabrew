import { readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { expect, test } from 'vite-plus/test'

import { installPackage } from '../src/features/install/install.ts'
import { publishPackage } from '../src/features/publish/publish.ts'
import { pandaErrorOf } from './support/errors.ts'
import { machOHeader, makeApp, makeBin } from './support/fixtures.ts'
import { REGISTRY, createWorld, fakePrompter } from './support/world.ts'

test('publishes an App as the first Artifact of a new Package', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })

  // Act
  const outcome = await world.publish([app])

  // Assert
  expect(outcome.status).toBe('published')
  expect(outcome.newPackage).toBe(true)
  const manifest = world.manifest('hello')
  expect(manifest?.artifacts).toHaveLength(1)
  expect(manifest?.artifacts[0]).toMatchObject({
    version: '1.0.0',
    revision: 0,
    arch: 'universal',
    publishedAt: '2026-12-02T03:00:00.000Z',
    apps: ['Hello.app'],
    bins: [],
  })
  expect(world.repo.releases.map((release) => release.tag)).toEqual(['hello@1.0.0'])
  expect(world.repo.releases[0]?.assets.map((asset) => asset.name)).toEqual([
    'hello-1.0.0-universal.tar.zst',
  ])
  expect(world.repo.commits.at(-1)).toBe('Publish hello 1.0.0')
})

test('raises the Revision when the same Version is published with changed content', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'a rebuilt app\n')

  // Act
  const outcome = await world.publish([app])

  // Assert
  expect(outcome.revision).toBe(1)
  expect(world.manifest('hello')?.artifacts.map((artifact) => artifact.revision)).toEqual([0, 1])
  expect(world.repo.releases.map((release) => release.tag)).toEqual([
    'hello@1.0.0',
    'hello@1.0.0_1',
  ])
  expect(world.repo.commits.at(-1)).toBe('Publish hello 1.0.0_1')
})

test('does not publish again when nothing changed since the latest Artifact', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])

  // Act
  const outcome = await world.publish([app])

  // Assert
  expect(outcome.status).toBe('unchanged')
  expect(outcome.revision).toBe(0)
  expect(world.repo.releases).toHaveLength(1)
  expect(world.manifest('hello')?.artifacts).toHaveLength(1)
})

test('starts a new Version at Revision 0 when the App reports a higher Version', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })])
  const rebuilt = await makeApp(path.join(world.buildDir, 'next'), 'Hello.app', {
    version: '1.1.0',
  })

  // Act
  const outcome = await world.publish([rebuilt])

  // Assert
  expect(outcome.version).toBe('1.1.0')
  expect(outcome.revision).toBe(0)
  expect(world.repo.releases.map((release) => release.tag)).toEqual(['hello@1.0.0', 'hello@1.1.0'])
})

test('takes --version over the Version the App reports', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })

  // Act
  const outcome = await world.publish([app], { version: '2.0.0-beta.1' })

  // Assert
  expect(outcome.version).toBe('2.0.0-beta.1')
  expect(world.repo.releases.map((release) => release.tag)).toEqual(['hello@2.0.0-beta.1'])
})

test('takes --name over the name derived from the App', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app')

  // Act
  const outcome = await world.publish([app], { name: 'greeter' })

  // Assert
  expect(outcome.name).toBe('greeter')
  expect(world.manifest('greeter')?.name).toBe('greeter')
})

test('stores the description and keeps it when a later Publish gives none', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app], { description: 'Says hello' })
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'changed\n')

  // Act
  await world.publish([app])

  // Assert
  expect(world.manifest('hello')?.description).toBe('Says hello')
})

test('asks for --version on the first Publish of a Package that has only a Bin', async () => {
  // Arrange
  const world = await createWorld()
  const bin = await makeBin(world.buildDir, 'hello')

  // Act
  const error = await pandaErrorOf(world.publish([bin]))

  // Assert
  expect(error.code).toBe('INVALID_INPUT')
  expect(error.message).toBe('hello has no Version yet.')
  expect(error.hint).toBe('Pass one with --version, for example `--version 1.0.0`.')
})

test('keeps the Version of a Bin-only Package and raises the Revision when --version is left out', async () => {
  // Arrange
  const world = await createWorld()
  const bin = await makeBin(world.buildDir, 'hello', '#!/bin/sh\necho one\n')
  await world.publish([bin], { version: '0.3.0' })
  await writeFile(bin, '#!/bin/sh\necho two\n')

  // Act
  const outcome = await world.publish([bin])

  // Assert
  expect(outcome.version).toBe('0.3.0')
  expect(outcome.revision).toBe(1)
})

test('publishes an App and a Bin together as one Package named after the App', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Strata.app', { version: '0.1.0' })
  const bin = await makeBin(path.join(world.buildDir, 'target'), 'strata')

  // Act
  const outcome = await world.publish([app, bin])

  // Assert
  expect(outcome.name).toBe('strata')
  expect(world.manifest('strata')?.artifacts[0]).toMatchObject({
    apps: ['Strata.app'],
    bins: ['strata'],
  })
})

test('records the architecture of an Apple silicon build in the Manifest and the archive name', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { content: machOHeader(['arm64']) })

  // Act
  const outcome = await world.publish([app])

  // Assert
  expect(outcome.arch).toBe('arm64')
  expect(world.repo.releases[0]?.assets[0]?.name).toBe('hello-1.0.0-arm64.tar.zst')
})

test('reports what a dry run would publish without changing the Registry', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })

  // Act
  const outcome = await world.publish([app], { dryRun: true })

  // Assert
  expect(outcome).toMatchObject({
    status: 'dry-run',
    name: 'hello',
    version: '1.0.0',
    revision: 0,
    newPackage: true,
  })
  expect(world.repo.releases).toEqual([])
  expect(world.manifest('hello')).toBe(undefined)
})

test('records the Package as installed when its App is published from the application folder', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.paths.appDir, 'Hello.app', { version: '1.0.0' })

  // Act
  const outcome = await world.publish([app])

  // Assert
  expect(outcome.recordedAsInstalled).toBe(true)
  expect(await world.receipts.read('hello')).toMatchObject({
    name: 'hello',
    version: '1.0.0',
    revision: 0,
    registry: REGISTRY,
    apps: [{ name: 'Hello.app', path: path.join(world.paths.appDir, 'Hello.app') }],
    bins: [],
  })
})

test('does not record a Package published from a build folder as installed', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app')

  // Act
  const outcome = await world.publish([app])

  // Assert
  expect(outcome.recordedAsInstalled).toBe(false)
  expect(await world.receipts.read('hello')).toBe(undefined)
})

test('keeps a failed upload out of the Manifest and cleans up after it on the next Publish', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  world.github.failNext({ method: 'POST', path: /\/assets$/ }, 500, 'storage is down')

  // Act
  const error = await pandaErrorOf(world.publish([app]))
  const manifestAfterFailure = world.manifest('hello')
  const retry = await world.publish([app])

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(manifestAfterFailure).toBe(undefined)
  expect(retry).toMatchObject({ status: 'published', revision: 0 })
  expect(world.repo.releases.map((release) => release.tag)).toEqual(['hello@1.0.0'])
  expect(world.repo.releases[0]?.assets).toHaveLength(1)
})

test('writes the Manifest again when the Registry changed while the archive was uploading', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  world.github.failNext(
    { method: 'PUT', path: /\/contents\/packages\/hello\.json$/ },
    409,
    'conflict',
  )

  // Act
  const outcome = await world.publish([app])

  // Assert
  expect(outcome.status).toBe('published')
  expect(world.manifest('hello')?.artifacts).toHaveLength(1)
})

test('uploads the archive with its length instead of chunked encoding', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app')

  // Act
  await world.publish([app])

  // Assert
  const upload = world.github.requests.find((request) => request.path.endsWith('/assets'))
  const stored = world.repo.releases[0]?.assets[0]?.content.length
  expect(upload?.contentLength).toBe(String(stored))
  expect(upload?.transferEncoding).toBe(undefined)
})

test('removes its temporary archive after a Publish', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app')

  // Act
  await world.publish([app])

  // Assert
  expect(await readdir(world.paths.tmpDir)).toEqual([])
})

test('refuses to publish without write access to the Registry and says why', async () => {
  // Arrange
  const world = await createWorld()
  world.repo.push = false
  const app = await makeApp(world.buildDir, 'Hello.app')

  // Act
  const error = await pandaErrorOf(world.publish([app]))

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(error.hint).toBe('The token may lack the "repo" scope, or write access to the Registry.')
})

test('reports a Manifest write that GitHub refuses for another reason than a conflict', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  world.github.failNext(
    { method: 'PUT', path: /\/contents\/packages\/hello\.json$/ },
    422,
    'path contains a malformed path component',
  )

  // Act
  const error = await pandaErrorOf(world.publish([app]))

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(error.message).toBe(
    'GitHub refused to write packages/hello.json: path contains a malformed path component',
  )
})

test('keeps the Release of another Package whose name and Version read the same when joined', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Notes.app')
  await world.publish([app], { name: 'notes', version: 'nightly-20261201' })

  // Act
  await world.publish([app], { name: 'notes-nightly', version: '20261201' })

  // Assert
  expect(world.repo.releases.map((release) => release.tag)).toEqual([
    'notes@nightly-20261201',
    'notes-nightly@20261201',
  ])
})

test('refuses to delete a Release that carries the tag of the next Revision but was made by hand', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  world.repo.releases.push({
    id: 900,
    tag: 'hello@1.0.0',
    name: 'My own notes',
    body: '',
    assets: [],
  })

  // Act
  const error = await pandaErrorOf(world.publish([app]))

  // Assert
  expect(error.code).toBe('CONFLICT')
  expect(error.message).toBe(
    'The Release "My own notes" already uses the tag hello@1.0.0 in panda-tester/registry, and no Publish of hello made it.',
  )
  expect(world.repo.releases.map((release) => release.name)).toEqual(['My own notes'])
})

test('withdraws its Release when the Manifest keeps changing, and says to run again', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  for (let conflict = 0; conflict < 3; conflict++) {
    world.github.failNext(
      { method: 'PUT', path: /\/contents\/packages\/hello\.json$/ },
      409,
      'conflict',
    )
  }

  // Act
  const error = await pandaErrorOf(world.publish([app]))

  // Assert
  expect(error.code).toBe('CONFLICT')
  expect(error.message).toBe('Another Publish of hello finished at the same time.')
  expect(world.repo.releases).toEqual([])
  expect(world.manifest('hello')).toBe(undefined)
})

test('leaves the Release of a Publish that finished meanwhile alone and retries on the next Revision', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  const other = await createWorld()
  await other.publish([await makeApp(other.buildDir, 'Hello.app', { version: '1.0.0' })])
  // Another Mac finishes publishing hello 1.0.0 right before this Mac creates its Release.
  world.github.beforeNext({ method: 'POST', path: /\/releases$/ }, () => {
    world.repo.files.set('packages/hello.json', other.repo.files.get('packages/hello.json') ?? '')
    world.repo.releases.push({
      id: 901,
      tag: 'hello@1.0.0',
      name: 'hello 1.0.0',
      body: '',
      assets: [],
    })
  })

  // Act
  const outcome = await world.publish([app])

  // Assert
  expect(outcome).toMatchObject({ status: 'published', version: '1.0.0', revision: 1 })
  expect(world.repo.releases.map((release) => release.id)).toContain(901)
  expect(world.repo.releases.map((release) => release.tag)).toEqual([
    'hello@1.0.0',
    'hello@1.0.0_1',
  ])
  expect(world.manifest('hello')?.artifacts.map((entry) => entry.revision)).toEqual([0, 1])
})

test("says that GitHub's rate limit is used up instead of blaming the token", async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  world.github.failNext(
    { method: 'GET', path: /\/contents\/packages\/hello\.json$/ },
    403,
    'API rate limit exceeded',
    { 'x-ratelimit-remaining': '0' },
  )

  // Act
  const error = await pandaErrorOf(world.publish([app]))

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(error.message).toBe("GitHub's rate limit is used up.")
  expect(error.hint).toBe('Wait a few minutes and try again.')
})

test('keeps the Receipt of a Package that also has a Bin installed when only its App is published in place', async () => {
  // Arrange
  const world = await createWorld()
  const build = path.join(world.buildDir, 'first')
  const app = await makeApp(build, 'Hello.app', { version: '1.0.0' })
  await world.publish([app, await makeBin(build, 'hello-cli')], { name: 'hello' })
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const installed = path.join(world.paths.appDir, 'Hello.app')
  await writeFile(path.join(installed, 'Contents', 'Resources', 'note.txt'), 'rebuilt in place\n')

  // Act
  const outcome = await world.publish([installed], { name: 'hello', force: true })

  // Assert
  expect(outcome.recordedAsInstalled).toBe(false)
  expect(await world.receipts.read('hello')).toMatchObject({
    version: '1.0.0',
    revision: 0,
    bins: [{ name: 'hello-cli' }],
  })
})

test('says in a dry run which App a Publish would leave out of the Package', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'STRATA.app', { version: '0.1.0' })
  const bin = await makeBin(world.buildDir, 'strata')
  await world.publish([app, bin], { name: 'strata' })

  // Act
  const outcome = await world.publish([bin], { dryRun: true })

  // Assert
  expect(outcome.dropped).toEqual({ apps: ['STRATA.app'], bins: [] })
  expect(outcome.artifact).toBe('0.1.0_1')
})

test('does not publish a Package without an App it had when nobody can be asked, until it is forced', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'STRATA.app', { version: '0.1.0' })
  const bin = await makeBin(world.buildDir, 'strata')
  await world.publish([app, bin], { name: 'strata' })

  // Act
  const error = await pandaErrorOf(world.publish([bin]))
  const forced = await world.publish([bin], { force: true })

  // Assert
  expect(error.code).toBe('NEEDS_FORCE')
  expect(error.message).toBe(
    'This Publish leaves STRATA.app out of strata; an upgrade would remove it from every Mac.',
  )
  expect(forced.status).toBe('published')
  expect(world.manifest('strata')?.artifacts.map((artifact) => artifact.apps)).toEqual([
    ['STRATA.app'],
    [],
  ])
})

test('publishes nothing when the user answers no to leaving an App out of the Package', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'STRATA.app', { version: '0.1.0' })
  const bin = await makeBin(world.buildDir, 'strata')
  await world.publish([app, bin], { name: 'strata' })
  const prompter = fakePrompter(false)

  // Act
  const error = await pandaErrorOf(
    publishPackage({ ...world.publishContext(), prompter }, [bin], {
      dryRun: false,
      force: false,
    }),
  )

  // Assert
  expect(error.code).toBe('CANCELLED')
  expect(prompter.asked).toEqual(['Publish strata 0.1.0_1 without STRATA.app?'])
  expect(world.manifest('strata')?.artifacts).toHaveLength(1)
})

test('publishes without the App when the user answers yes to leaving it out', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'STRATA.app', { version: '0.1.0' })
  const bin = await makeBin(world.buildDir, 'strata')
  await world.publish([app, bin], { name: 'strata' })
  const prompter = fakePrompter(true)

  // Act
  const outcome = await publishPackage({ ...world.publishContext(), prompter }, [bin], {
    dryRun: false,
    force: false,
  })

  // Assert
  expect(outcome.status).toBe('published')
  expect(prompter.asked).toEqual(['Publish strata 0.1.0_1 without STRATA.app?'])
  expect(world.manifest('strata')?.artifacts.map((artifact) => artifact.apps)).toEqual([
    ['STRATA.app'],
    [],
  ])
})

test('asks before a Publish leaves out an App that Macs of its architecture have, when a build for the other architecture was published last', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Strata.app', { content: machOHeader(['arm64']) })
  const arm = await makeBin(path.join(world.buildDir, 'arm64'), 'strata', machOHeader(['arm64']))
  await world.publish([app, arm], { name: 'strata' })
  // The Intel build never had the App.
  const intel = await makeBin(path.join(world.buildDir, 'x64'), 'strata', machOHeader(['x64']))
  await world.publish([intel], { name: 'strata', version: '1.0.0', force: true })

  // Act
  const error = await pandaErrorOf(world.publish([arm], { name: 'strata', version: '1.1.0' }))

  // Assert
  expect(error.code).toBe('NEEDS_FORCE')
  expect(world.manifest('strata')?.artifacts).toHaveLength(2)
})

test('does not ask an Intel Publish about an App that only Apple silicon Macs ever had', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Strata.app', { content: machOHeader(['arm64']) })
  const arm = await makeBin(path.join(world.buildDir, 'arm64'), 'strata', machOHeader(['arm64']))
  await world.publish([app, arm], { name: 'strata' })

  // Act
  const intel = await makeBin(path.join(world.buildDir, 'x64'), 'strata', machOHeader(['x64']))
  const outcome = await world.publish([intel], { name: 'strata', version: '1.0.0' })

  // Assert
  expect(outcome.status).toBe('published')
  expect(outcome.dropped).toEqual({ apps: [], bins: [] })
})

test('lets two concurrent Publishes of the same Version succeed with distinct Revisions without deleting each other', async () => {
  // Arrange
  const world = await createWorld()
  const appA = await makeApp(path.join(world.buildDir, 'mac-a'), 'Hello.app', {
    version: '1.0.0',
    content: machOHeader(['arm64']),
  })
  const appB = await makeApp(path.join(world.buildDir, 'mac-b'), 'Hello.app', {
    version: '1.0.0',
    content: machOHeader(['x64']),
  })

  // Act
  const [first, second] = await Promise.all([world.publish([appA]), world.publish([appB])])

  // Assert
  expect(first.status).toBe('published')
  expect(second.status).toBe('published')
  expect([first.revision, second.revision].toSorted((a, b) => a - b)).toEqual([0, 1])
  expect(world.repo.releases.map((release) => release.tag).sort()).toEqual([
    'hello@1.0.0',
    'hello@1.0.0_1',
  ])
  expect(world.repo.releases.every((release) => release.assets.length === 1)).toBe(true)
  expect(world.manifest('hello')?.artifacts).toHaveLength(2)
})

test('does not delete an in-flight peer Release when another Mac is still uploading the same Revision', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  // Peer Mac has created Release 950 (zero assets so far, not yet in Manifest) and is actively uploading.
  world.repo.releases.push({
    id: 950,
    tag: 'hello@1.0.0',
    name: 'hello 1.0.0',
    body: '',
    assets: [],
  })
  world.repo.tags.add('hello@1.0.0')

  // Act
  const outcome = await world.publish([app])

  // Assert
  expect(outcome).toMatchObject({ status: 'published', version: '1.0.0', revision: 1 })
  expect(world.repo.releases.map((release) => release.id)).toContain(950)
  expect(world.repo.releases.map((release) => release.tag)).toEqual([
    'hello@1.0.0',
    'hello@1.0.0_1',
  ])
})

test('reconciles a dropped response after GitHub already committed the Manifest and keeps the Release live', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  world.github.failAfterNext(
    { method: 'PUT', path: /\/contents\/packages\/hello\.json$/ },
    502,
    'Bad Gateway',
  )

  // Act
  const outcome = await world.publish([app])

  // Assert
  expect(outcome).toMatchObject({ status: 'published', version: '1.0.0', revision: 0 })
  expect(world.manifest('hello')?.artifacts).toHaveLength(1)
  expect(world.repo.releases).toHaveLength(1)
})

test('aborts with CONFLICT if a concurrent Publish adds a Bin that this Publish would silently drop', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  const bin = await makeBin(world.buildDir, 'hello-cli')
  await world.publish([app], { name: 'hello' })
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'app-only rebuild\n')
  // Prepare a concurrent Manifest that adds hello-cli while this app-only Publish is uploading.
  const peer = await createWorld()
  await peer.publish([app, bin], { name: 'hello', version: '1.1.0' })
  world.github.beforeNext({ method: 'PUT', path: /\/contents\/packages\/hello\.json$/ }, () => {
    world.repo.files.set('packages/hello.json', peer.repo.files.get('packages/hello.json')!)
  })

  // Act
  const error = await pandaErrorOf(world.publish([app], { name: 'hello', version: '1.0.0' }))

  // Assert
  expect(error.code).toBe('CONFLICT')
  expect(error.message).toBe(
    'Another Publish of hello added hello-cli while this one was uploading.',
  )
  // Our unreferenced Release was withdrawn cleanly on abort.
  expect(world.repo.releases.map((release) => release.tag)).toEqual(['hello@1.0.0'])
})

test('cleans up its Release and git tag immediately when GitHub definitively refuses the Manifest write', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  world.github.failNext({ method: 'PUT', path: /\/contents\/packages\/hello\.json$/ }, 422, 'bad')

  // Act
  const error = await pandaErrorOf(world.publish([app]))

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(world.repo.releases).toEqual([])
  expect([...world.repo.tags]).toEqual([])
})

test('aborts instead of resurrecting a Package that was unpublished while a Publish was uploading', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'rebuilt\n')
  // Concurrent Unpublish deletes packages/hello.json right before our Manifest PUT lands.
  world.github.beforeNext({ method: 'PUT', path: /\/contents\/packages\/hello\.json$/ }, () => {
    world.repo.files.delete('packages/hello.json')
  })

  // Act
  const error = await pandaErrorOf(world.publish([app]))

  // Assert
  expect(error.code).toBe('CONFLICT')
  expect(world.manifest('hello')).toBe(undefined)
  expect(world.repo.releases.map((release) => release.tag)).toEqual(['hello@1.0.0'])
})

test('marks only the winning first Publish as newPackage when two Macs race on a new Package', async () => {
  // Arrange
  const world = await createWorld()
  const firstApp = await makeApp(path.join(world.buildDir, 'mac-a'), 'Hello.app', {
    version: '1.0.0',
  })
  const secondApp = await makeApp(path.join(world.buildDir, 'mac-b'), 'Hello.app', {
    version: '1.1.0',
  })
  await writeFile(path.join(secondApp, 'Contents', 'Resources', 'note.txt'), 'second\n')
  world.github.beforeNext(
    { method: 'PUT', path: /\/contents\/packages\/hello\.json$/ },
    async () => {
      await world.publish([firstApp], { name: 'hello' })
    },
  )

  // Act
  const second = await world.publish([secondApp], { name: 'hello' })

  // Assert
  expect(second.status).toBe('published')
  expect(second.newPackage).toBe(false)
})

test('preserves a pre-existing bare git tag when upload fails and rolls back its Release', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  world.repo.tags.add('hello@1.0.0')
  world.github.failNext({ method: 'POST', path: /\/releases\/\d+\/assets$/ }, 500, 'upload failed')

  // Act
  const error = await pandaErrorOf(world.publish([app]))

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(world.repo.releases).toEqual([])
  expect(world.repo.tags.has('hello@1.0.0')).toBe(true)
})

test('names the occupied Release tags and recovery hint when five abandoned Releases block a Version', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  for (let revision = 0; revision < 5; revision++) {
    const tag = revision === 0 ? 'hello@1.0.0' : `hello@1.0.0_${revision}`
    const title = revision === 0 ? 'hello 1.0.0' : `hello 1.0.0_${revision}`
    world.repo.releases.push({ id: 900 + revision, tag, name: title, body: '', assets: [] })
    world.repo.tags.add(tag)
  }

  // Act
  const error = await pandaErrorOf(world.publish([app]))

  // Assert
  expect(error.code).toBe('CONFLICT')
  expect(error.message).toContain(
    'hello@1.0.0, hello@1.0.0_1, hello@1.0.0_2, hello@1.0.0_3, hello@1.0.0_4',
  )
  expect(error.hint).toContain('delete abandoned Releases on GitHub')
})

test('refuses to resurrect an existing Package that was unpublished before Release claim even with --force', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await world.publish([app])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'rebuilt\n')
  // Delete packages/hello.json right before publishArtifact reads it (after publishPackage saw it).
  world.github.beforeNext({ method: 'GET', path: /\/contents\/packages\/hello\.json$/ }, () => {
    // First GET is publishPackage's initial read; remove before the second GET inside publishArtifact.
    world.github.beforeNext({ method: 'GET', path: /\/contents\/packages\/hello\.json$/ }, () => {
      world.repo.files.delete('packages/hello.json')
    })
  })

  // Act
  const error = await pandaErrorOf(world.publish([app], { force: true }))

  // Assert
  expect(error.code).toBe('CONFLICT')
  expect(world.manifest('hello')).toBe(undefined)
  expect(world.repo.releases.map((release) => release.tag)).toEqual(['hello@1.0.0'])
})

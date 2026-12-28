import { chmod, mkdir, readFile, readdir, readlink, rm, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { expect, test } from 'vite-plus/test'

import { PandaError } from '../src/core/errors.ts'
import { exec } from '../src/core/exec.ts'
import { pathExists } from '../src/core/fs.ts'
import { digestTree } from '../src/features/artifact/digest.ts'
import {
  findOutdated,
  installPackage,
  uninstallPackage,
  upgradePackages,
} from '../src/features/install/install.ts'
import { GitHubClient } from '../src/features/registry/github.ts'
import { Registry } from '../src/features/registry/registry.ts'
import { pandaErrorOf } from './support/errors.ts'
import { machOHeader, makeApp, makeBin } from './support/fixtures.ts'
import { REGISTRY, createWorld, fakePrompter } from './support/world.ts'
import type { World } from './support/world.ts'

/** Publishes `Hello.app` as the Package `hello` from a build folder of its own, with a note that tells builds apart. */
async function publishHello(world: World, version: string, note = 'bamboo\n'): Promise<string> {
  const app = await makeApp(path.join(world.buildDir, `${version}-${note.trim()}`), 'Hello.app', {
    version,
  })
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), note)
  await world.publish([app])
  return app
}

/** Reads the note of the installed `Hello.app`, which says which build is in place. */
function installedNote(world: World): Promise<string> {
  return readFile(
    path.join(world.paths.appDir, 'Hello.app', 'Contents', 'Resources', 'note.txt'),
    'utf8',
  )
}

test('installs the App of a Package into the application folder and writes a Receipt', async () => {
  // Arrange
  const world = await createWorld()
  const built = await publishHello(world, '1.0.0')

  // Act
  const outcome = await installPackage(world.installContext(), { name: 'hello' }, { force: false })

  // Assert
  const installed = path.join(world.paths.appDir, 'Hello.app')
  expect(outcome).toMatchObject({
    name: 'hello',
    version: '1.0.0',
    revision: 0,
    status: 'installed',
    apps: [installed],
  })
  expect((await digestTree([installed])).digest).toBe((await digestTree([built])).digest)
  expect(await world.receipts.read('hello')).toMatchObject({
    name: 'hello',
    version: '1.0.0',
    revision: 0,
    registry: REGISTRY,
    installedAt: '2026-12-02T03:00:00.000Z',
    apps: [{ name: 'Hello.app', path: installed }],
  })
})

test('installs a Bin as a command on the bin folder that runs the published file', async () => {
  // Arrange
  const world = await createWorld()
  const bin = await makeBin(world.buildDir, 'hello', '#!/bin/sh\necho "hello from the bin"\n')
  await world.publish([bin], { version: '0.1.0' })

  // Act
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })

  // Assert
  const link = path.join(world.paths.binDir, 'hello')
  expect(await readlink(link)).toBe(
    path.join(world.paths.packagesDir, 'hello', '0.1.0', 'bin', 'hello'),
  )
  expect((await exec(link, [])).stdout).toBe('hello from the bin\n')
})

test('never sends the GitHub token to the storage host an Artifact is downloaded from', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')

  // Act
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })

  // Assert
  const download = world.github.requests.find((request) => request.path.startsWith('/_storage/'))
  expect(download?.method).toBe('GET')
  expect(download?.authorization).toBe(undefined)
})

test('says where to look when the Registry has no such Package', async () => {
  // Arrange
  const world = await createWorld()

  // Act
  const error = await pandaErrorOf(
    installPackage(world.installContext(), { name: 'nope' }, { force: false }),
  )

  // Assert
  expect(error.code).toBe('PACKAGE_NOT_FOUND')
  expect(error.message).toBe('panda-tester/registry has no Package "nope".')
  expect(error.hint).toBe('See what it has with `panda search`.')
})

test('asks before replacing an App that Pandabrew did not install, and moves the old one to the Trash on yes', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'from the registry\n')
  const existing = await makeApp(world.paths.appDir, 'Hello.app')
  await writeFile(path.join(existing, 'Contents', 'Resources', 'note.txt'), 'copied by hand\n')
  const prompter = fakePrompter(true)

  // Act
  await installPackage(world.installContext({ prompter }), { name: 'hello' }, { force: false })

  // Assert
  expect(prompter.asked).toEqual([
    `${existing} was not installed by Pandabrew. Replace it? The current one moves to the Trash.`,
  ])
  expect(await installedNote(world)).toBe('from the registry\n')
  const trashed = path.join(
    world.paths.trashDir ?? '',
    'Hello.app',
    'Contents',
    'Resources',
    'note.txt',
  )
  expect(await readFile(trashed, 'utf8')).toBe('copied by hand\n')
})

test('leaves an App that Pandabrew did not install untouched when the user says no', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'from the registry\n')
  const existing = await makeApp(world.paths.appDir, 'Hello.app')
  await writeFile(path.join(existing, 'Contents', 'Resources', 'note.txt'), 'copied by hand\n')

  // Act
  const error = await pandaErrorOf(
    installPackage(
      world.installContext({ prompter: fakePrompter(false) }),
      { name: 'hello' },
      { force: false },
    ),
  )

  // Assert
  expect(error.code).toBe('CANCELLED')
  expect(await installedNote(world)).toBe('copied by hand\n')
  expect(await world.receipts.read('hello')).toBe(undefined)
})

test('refuses to replace an App it did not install when nobody can be asked, and names --force', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')
  const existing = await makeApp(world.paths.appDir, 'Hello.app')

  // Act
  const error = await pandaErrorOf(
    installPackage(world.installContext(), { name: 'hello' }, { force: false }),
  )

  // Assert
  expect(error.code).toBe('NEEDS_FORCE')
  expect(error.message).toBe(`${existing} already exists and was not installed by Pandabrew.`)
  expect(error.hint).toBe('Run the command again with --force to go ahead.')
})

test('replaces an App it did not install without asking when --force is given', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'from the registry\n')
  await makeApp(world.paths.appDir, 'Hello.app')

  // Act
  const outcome = await installPackage(world.installContext(), { name: 'hello' }, { force: true })

  // Assert
  expect(outcome.status).toBe('installed')
  expect(await installedNote(world)).toBe('from the registry\n')
  expect(await readdir(world.paths.trashDir ?? '')).toEqual(['Hello.app'])
})

test('downloads nothing when the same Artifact is installed a second time', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const downloadsBefore = world.github.requests.filter((request) =>
    request.path.startsWith('/_storage/'),
  ).length

  // Act
  const outcome = await installPackage(world.installContext(), { name: 'hello' }, { force: false })

  // Assert
  const downloadsAfter = world.github.requests.filter((request) =>
    request.path.startsWith('/_storage/'),
  ).length
  expect(outcome.status).toBe('already-installed')
  expect(downloadsBefore).toBe(1)
  expect(downloadsAfter).toBe(1)
})

test('installs again when the App of an installed Package was deleted by hand', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  await rm(path.join(world.paths.appDir, 'Hello.app'), { recursive: true })

  // Act
  const outcome = await installPackage(world.installContext(), { name: 'hello' }, { force: false })

  // Assert
  expect(outcome.status).toBe('reinstalled')
  expect(await pathExists(path.join(world.paths.appDir, 'Hello.app'))).toBe(true)
})

test('installs an older Artifact when its Version is named', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'first\n')
  await publishHello(world, '1.1.0', 'second\n')

  // Act
  const outcome = await installPackage(
    world.installContext(),
    { name: 'hello', version: '1.0.0' },
    { force: false },
  )

  // Assert
  expect(outcome.version).toBe('1.0.0')
  expect(await installedNote(world)).toBe('first\n')
})

test('installs one exact Revision when it is named', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'first\n')
  await publishHello(world, '1.0.0', 'second\n')
  await publishHello(world, '1.0.0', 'third\n')

  // Act
  const outcome = await installPackage(
    world.installContext(),
    { name: 'hello', version: '1.0.0', revision: 1 },
    { force: false },
  )

  // Assert
  expect(outcome.revision).toBe(1)
  expect(await installedNote(world)).toBe('second\n')
})

test('rejects a download that does not match the checksum in the Manifest and installs nothing', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')
  const asset = world.repo.releases[0]?.assets[0]
  if (asset) asset.content = Buffer.from('tampered')

  // Act
  const error = await pandaErrorOf(
    installPackage(world.installContext(), { name: 'hello' }, { force: false }),
  )

  // Assert
  expect(error.code).toBe('CHECKSUM_MISMATCH')
  expect(await pathExists(path.join(world.paths.appDir, 'Hello.app'))).toBe(false)
  expect(await world.receipts.read('hello')).toBe(undefined)
})

test('refuses an Artifact built for the other architecture', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { content: machOHeader(['arm64']) })
  await world.publish([app])

  // Act
  const error = await pandaErrorOf(
    installPackage(world.installContext({ host: 'x64' }), { name: 'hello' }, { force: false }),
  )

  // Assert
  expect(error.code).toBe('ARCH_MISMATCH')
  expect(error.message).toBe('hello is published for arm64 only; this Mac is x64.')
})

test('refuses to install an App that an installed Package of another name owns', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app')
  await world.publish([app], { name: 'hello' })
  await world.publish([app], { name: 'greeter' })
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })

  // Act
  const error = await pandaErrorOf(
    installPackage(world.installContext(), { name: 'greeter' }, { force: true }),
  )

  // Assert
  expect(error.code).toBe('CONFLICT')
  expect(error.message).toBe(
    `${path.join(world.paths.appDir, 'Hello.app')} belongs to the Package "hello".`,
  )
  expect(error.hint).toBe('Uninstall it first with `panda uninstall hello`.')
})

test('removes the quarantine mark an App carried from the Mac it was built on', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app')
  await exec('/usr/bin/xattr', ['-w', 'com.apple.quarantine', '0081;00000000;Safari;', app])
  await world.publish([app])

  // Act
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })

  // Assert
  const attributes = await exec('/usr/bin/xattr', [path.join(world.paths.appDir, 'Hello.app')])
  expect(attributes.stdout).not.toContain('com.apple.quarantine')
})

test('warns when the folder of an installed Bin is not on PATH', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeBin(world.buildDir, 'hello')], { version: '0.1.0' })

  // Act
  const outcome = await installPackage(
    world.installContext({ env: { PATH: '/usr/bin:/bin' } }),
    { name: 'hello' },
    { force: false },
  )

  // Assert
  expect(outcome.warnings).toEqual([
    `${world.paths.binDir} is not on your PATH; add it to run hello`,
  ])
})

test('asks before replacing a command of the same name that Pandabrew did not install', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeBin(world.buildDir, 'hello', '#!/bin/sh\necho new\n')], {
    version: '0.1.0',
  })
  const existing = await makeBin(world.paths.binDir, 'hello', '#!/bin/sh\necho old\n')
  const prompter = fakePrompter(true)

  // Act
  await installPackage(world.installContext({ prompter }), { name: 'hello' }, { force: false })

  // Assert
  expect(prompter.asked).toEqual([
    `${existing} was not installed by Pandabrew. Replace it? The current one moves to the Trash.`,
  ])
  expect((await exec(existing, [])).stdout).toBe('new\n')
  expect(await readFile(path.join(world.paths.trashDir ?? '', 'hello'), 'utf8')).toBe(
    '#!/bin/sh\necho old\n',
  )
})

test('upgrades to the Artifact published last and moves the previous App to the Trash', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'first\n')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  await publishHello(world, '1.0.0', 'second\n')

  // Act
  const outcome = await upgradePackages(world.installContext(), [], { force: false })

  // Assert
  expect(outcome.upgraded).toMatchObject([
    {
      name: 'hello',
      version: '1.0.0',
      revision: 1,
      artifact: '1.0.0_1',
      status: 'upgraded',
      previous: { version: '1.0.0', revision: 0, artifact: '1.0.0' },
    },
  ])
  expect(await installedNote(world)).toBe('second\n')
  const trashed = path.join(
    world.paths.trashDir ?? '',
    'Hello.app',
    'Contents',
    'Resources',
    'note.txt',
  )
  expect(await readFile(trashed, 'utf8')).toBe('first\n')
  expect(await world.receipts.read('hello')).toMatchObject({ version: '1.0.0', revision: 1 })
})

test('quits a running App before replacing it and opens it again afterwards', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'first\n')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  await publishHello(world, '1.1.0', 'second\n')
  const installed = path.join(world.paths.appDir, 'Hello.app')
  world.system.running.add(installed)
  const prompter = fakePrompter(true)

  // Act
  await upgradePackages(world.installContext({ prompter }), [], { force: false })

  // Assert
  expect(prompter.asked).toEqual([
    'Hello.app is running. Quit it to continue? It is opened again afterwards.',
  ])
  expect(world.system.quit).toEqual([installed])
  // The user said yes to quitting, not to ending the App: no signal without --force.
  expect(world.system.forced).toEqual([false])
  expect(world.system.launched).toEqual([installed])
  expect(await installedNote(world)).toBe('second\n')
})

test('refuses to quit a running App when nobody can be asked, and leaves it as it is', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'first\n')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  await publishHello(world, '1.1.0', 'second\n')
  world.system.running.add(path.join(world.paths.appDir, 'Hello.app'))

  // Act
  const outcome = await upgradePackages(world.installContext(), [], { force: false })

  // Assert
  expect(outcome.upgraded).toEqual([])
  expect(outcome.failed.map((entry) => [entry.name, entry.code, entry.message])).toEqual([
    ['hello', 'NEEDS_FORCE', 'Hello.app is running.'],
  ])
  expect(world.system.quit).toEqual([])
  expect(await installedNote(world)).toBe('first\n')
})

test('shows what would be upgraded and changes nothing when the answer is no', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'first\n')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  await publishHello(world, '1.1.0', 'second\n')
  const prompter = fakePrompter(false)

  // Act
  const error = await pandaErrorOf(
    upgradePackages(world.installContext({ prompter }), [], { force: false, ask: true }),
  )

  // Assert
  expect(prompter.asked).toEqual(['Upgrade them?'])
  expect(error.code).toBe('CANCELLED')
  expect(error.message).toBe('Cancelled: no Package was upgraded.')
  expect(await installedNote(world)).toBe('first\n')
})

test('upgrades every outdated Package after one yes', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'first\n')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  await publishHello(world, '1.1.0', 'second\n')
  const prompter = fakePrompter(true)

  // Act
  const outcome = await upgradePackages(world.installContext({ prompter }), [], {
    force: false,
    ask: true,
  })

  // Assert
  expect(prompter.asked).toEqual(['Upgrade them?'])
  expect(outcome.upgraded.map((entry) => entry.artifact)).toEqual(['1.1.0'])
  expect(await installedNote(world)).toBe('second\n')
})

test('asks nothing when every Package has the latest Artifact', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const prompter = fakePrompter()

  // Act
  const outcome = await upgradePackages(world.installContext({ prompter }), [], {
    force: false,
    ask: true,
  })

  // Assert
  expect(prompter.asked).toEqual([])
  expect(outcome.current).toEqual(['hello'])
})

test('upgrades without the question in a script, where nobody can answer', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'first\n')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  await publishHello(world, '1.1.0', 'second\n')

  // Act
  const outcome = await upgradePackages(world.installContext(), [], { force: false, ask: true })

  // Assert
  expect(outcome.upgraded.map((entry) => entry.artifact)).toEqual(['1.1.0'])
  expect(await installedNote(world)).toBe('second\n')
})

test('upgrades again without a question after an upgrade that stopped between two Bins', async () => {
  // Arrange
  const world = await createWorld()
  const first = await makeBin(world.buildDir, 'aaa', '#!/bin/sh\necho a1\n')
  const second = await makeBin(world.buildDir, 'bbb')
  await world.publish([first, second], { name: 'tools', version: '0.1.0' })
  await installPackage(world.installContext(), { name: 'tools' }, { force: false })
  await writeFile(first, '#!/bin/sh\necho a2\n')
  await world.publish([first, second], { name: 'tools', version: '0.2.0' })
  // A folder where the file of the second Bin goes stops the upgrade after the first link was switched.
  const blocker = path.join(world.paths.packagesDir, 'tools', '0.2.0', 'bin', 'bbb')
  await mkdir(blocker, { recursive: true })
  await upgradePackages(world.installContext(), [], { force: false }).catch(() => undefined)
  await rm(blocker, { recursive: true })

  // Act
  const outcome = await upgradePackages(world.installContext(), [], { force: false })

  // Assert
  expect(outcome.failed).toEqual([])
  expect(outcome.upgraded.map((entry) => entry.artifact)).toEqual(['0.2.0'])
})

test('reports a Package that already has the latest Artifact as current', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })

  // Act
  const outcome = await upgradePackages(world.installContext(), [], { force: false })

  // Assert
  expect(outcome).toEqual({ upgraded: [], current: ['hello'], skipped: [], failed: [] })
})

test('skips a Package that is no longer in the Registry instead of failing the upgrade', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  world.repo.files.delete('packages/hello.json')

  // Act
  const outcome = await upgradePackages(world.installContext(), [], { force: false })

  // Assert
  expect(outcome.skipped).toEqual([{ name: 'hello', reason: 'no longer in panda-tester/registry' }])
})

test('follows a Package back to an older Version when that was published last', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '2.0.0', 'two\n')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  await publishHello(world, '1.9.0', 'rollback\n')

  // Act
  const outcome = await upgradePackages(world.installContext(), ['hello'], { force: false })

  // Assert
  expect(outcome.upgraded.map((entry) => entry.version)).toEqual(['1.9.0'])
  expect(await installedNote(world)).toBe('rollback\n')
})

test('removes the command of a Bin that the new Artifact no longer has', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  const bin = await makeBin(path.join(world.buildDir, 'bin'), 'hello-cli')
  await world.publish([app, bin])
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'app only now\n')
  await world.publish([app], { force: true })

  // Act
  await upgradePackages(world.installContext(), [], { force: false })

  // Assert
  expect(await pathExists(path.join(world.paths.binDir, 'hello-cli'))).toBe(false)
  expect(await pathExists(path.join(world.paths.packagesDir, 'hello', '1.0.0'))).toBe(false)
  expect((await world.receipts.read('hello'))?.bins).toEqual([])
})

test('asks before removing an App the new Artifact leaves out while it is running', async () => {
  // Arrange
  const world = await createWorld()
  const first = path.join(world.buildDir, 'first')
  const hello = await makeApp(first, 'Hello.app', { version: '1.0.0' })
  const extra = await makeApp(first, 'Extra.app', { version: '1.0.0' })
  await world.publish([hello, extra], { name: 'hello' })
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const second = await makeApp(path.join(world.buildDir, 'second'), 'Hello.app', {
    version: '1.1.0',
  })
  await world.publish([second], { name: 'hello', force: true })
  const leftOut = path.join(world.paths.appDir, 'Extra.app')
  world.system.running.add(leftOut)
  const prompter = fakePrompter(true)

  // Act
  const outcome = await upgradePackages(world.installContext({ prompter }), [], { force: false })

  // Assert
  expect(prompter.asked).toEqual([
    'Extra.app is no longer part of hello and is running. Quit it to remove it?',
  ])
  expect(world.system.quit).toEqual([leftOut])
  // It is removed, not opened again.
  expect(world.system.launched).toEqual([])
  expect(await pathExists(leftOut)).toBe(false)
  expect(await pathExists(path.join(world.paths.trashDir ?? '', 'Extra.app'))).toBe(true)
  expect(outcome.upgraded.map((entry) => entry.name)).toEqual(['hello'])
})

test('leaves a running App the new Artifact leaves out in place when nobody can be asked', async () => {
  // Arrange
  const world = await createWorld()
  const first = path.join(world.buildDir, 'first')
  const hello = await makeApp(first, 'Hello.app', { version: '1.0.0' })
  const extra = await makeApp(first, 'Extra.app', { version: '1.0.0' })
  await world.publish([hello, extra], { name: 'hello' })
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const second = await makeApp(path.join(world.buildDir, 'second'), 'Hello.app', {
    version: '1.1.0',
  })
  await world.publish([second], { name: 'hello', force: true })
  const leftOut = path.join(world.paths.appDir, 'Extra.app')
  world.system.running.add(leftOut)

  // Act
  const outcome = await upgradePackages(world.installContext(), [], { force: false })

  // Assert
  expect(outcome.upgraded).toEqual([])
  expect(outcome.failed.map((entry) => [entry.name, entry.code])).toEqual([
    ['hello', 'NEEDS_FORCE'],
  ])
  expect(world.system.quit).toEqual([])
  expect(await pathExists(leftOut)).toBe(true)
  expect((await world.receipts.read('hello'))?.version).toBe('1.0.0')
})

test('reports the upgrade as done and keeps a left-out App findable when the Trash refuses it', async () => {
  // Arrange
  const world = await createWorld()
  const first = path.join(world.buildDir, 'first')
  const hello = await makeApp(first, 'Hello.app', { version: '1.0.0' })
  const extra = await makeApp(first, 'Extra.app', { version: '1.0.0' })
  await world.publish([hello, extra], { name: 'hello' })
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const second = await makeApp(path.join(world.buildDir, 'second'), 'Hello.app', {
    version: '1.1.0',
  })
  await world.publish([second], { name: 'hello', force: true })
  const realTrash = world.system.trash
  world.system.trash = (target) =>
    path.basename(target) === 'Extra.app'
      ? Promise.reject(new PandaError('SYSTEM_ERROR', `${target} could not be moved to the Trash.`))
      : realTrash(target)

  // Act
  const outcome = await upgradePackages(world.installContext(), [], { force: false })

  // Assert
  expect(outcome.failed).toEqual([])
  expect(outcome.upgraded.map((entry) => entry.artifact)).toEqual(['1.1.0'])
  expect(outcome.upgraded[0]?.warnings).toEqual([
    expect.stringMatching(
      /^Extra\.app could not be moved to the Trash; it is kept at .+\/replaced\/app-.+\/Extra\.app$/,
    ),
  ])
  // Kept where doctor can find it, not left unmanaged in the App folder.
  const holders = await readdir(world.paths.replacedDir)
  expect(holders).toHaveLength(1)
  expect(await readdir(path.join(world.paths.replacedDir, holders[0] ?? ''))).toEqual(['Extra.app'])
  expect(await pathExists(path.join(world.paths.appDir, 'Extra.app'))).toBe(false)
  expect((await world.receipts.read('hello'))?.version).toBe('1.1.0')
})

test('says a named Package is not installed instead of upgrading nothing', async () => {
  // Arrange
  const world = await createWorld()

  // Act
  const error = await pandaErrorOf(
    upgradePackages(world.installContext(), ['hello'], { force: false }),
  )

  // Assert
  expect(error.code).toBe('NOT_INSTALLED')
  expect(error.message).toBe('hello is not installed.')
})

test('lists an installed Package as outdated once a newer Artifact is published', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'first\n')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  await publishHello(world, '1.0.0', 'second\n')

  // Act
  const report = await findOutdated(world.installContext())

  // Assert
  expect(report).toEqual({
    outdated: [
      {
        name: 'hello',
        installed: { version: '1.0.0', revision: 0, artifact: '1.0.0' },
        latest: { version: '1.0.0', revision: 1, artifact: '1.0.0_1' },
      },
    ],
    skipped: [],
  })
})

test('uninstalls an App by moving it to the Trash and forgetting the Package', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'keep me recoverable\n')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })

  // Act
  const outcome = await uninstallPackage(world.installContext(), 'hello', { force: false })

  // Assert
  const installed = path.join(world.paths.appDir, 'Hello.app')
  expect(outcome.removed).toEqual([installed])
  expect(await pathExists(installed)).toBe(false)
  const trashed = path.join(
    world.paths.trashDir ?? '',
    'Hello.app',
    'Contents',
    'Resources',
    'note.txt',
  )
  expect(await readFile(trashed, 'utf8')).toBe('keep me recoverable\n')
  expect(await world.receipts.read('hello')).toBe(undefined)
})

test('uninstalls a Bin by removing its command and its file', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeBin(world.buildDir, 'hello')], { version: '0.1.0' })
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })

  // Act
  await uninstallPackage(world.installContext(), 'hello', { force: false })

  // Assert
  expect(await pathExists(path.join(world.paths.binDir, 'hello'))).toBe(false)
  expect(await pathExists(path.join(world.paths.packagesDir, 'hello'))).toBe(false)
})

test('leaves a command alone that someone replaced after the Install', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeBin(world.buildDir, 'hello')], { version: '0.1.0' })
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const link = path.join(world.paths.binDir, 'hello')
  await rm(link)
  await writeFile(link, '#!/bin/sh\necho mine\n')

  // Act
  const outcome = await uninstallPackage(world.installContext(), 'hello', { force: false })

  // Assert
  expect(outcome.removed).toEqual([])
  expect(await readFile(link, 'utf8')).toBe('#!/bin/sh\necho mine\n')
})

test('quits a running App before uninstalling it when --force is given', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const installed = path.join(world.paths.appDir, 'Hello.app')
  world.system.running.add(installed)

  // Act
  await uninstallPackage(world.installContext(), 'hello', { force: true })

  // Assert
  expect(world.system.quit).toEqual([installed])
  expect(world.system.forced).toEqual([true])
  expect(await pathExists(installed)).toBe(false)
})

test('says a Package is not installed instead of uninstalling nothing', async () => {
  // Arrange
  const world = await createWorld()

  // Act
  const error = await pandaErrorOf(
    uninstallPackage(world.installContext(), 'hello', { force: false }),
  )

  // Assert
  expect(error.code).toBe('NOT_INSTALLED')
  expect(error.hint).toBe('See what is installed with `panda list`.')
})

test('opens a running App again when the upgrade fails after it was quit', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'first\n')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const second = path.join(world.buildDir, 'second')
  const app = await makeApp(second, 'Hello.app', { version: '1.1.0' })
  await world.publish([app, await makeBin(second, 'hello-cli')], { name: 'hello' })
  const installed = path.join(world.paths.appDir, 'Hello.app')
  world.system.running.add(installed)
  // A file where the Bin folder should be makes the step after the App fail.
  await writeFile(world.paths.binDir, 'not a folder\n')

  // Act
  const failure: unknown = await upgradePackages(world.installContext(), [], { force: true }).then(
    () => undefined,
    (reason: unknown) => reason,
  )

  // Assert
  expect(failure).toBeInstanceOf(Error)
  expect(world.system.quit).toEqual([installed])
  expect(world.system.forced).toEqual([true])
  expect(world.system.launched).toEqual([installed])
})

test('opens an App again that finished quitting only after the upgrade had given up on it', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'first\n')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  await publishHello(world, '1.1.0', 'second\n')
  const installed = path.join(world.paths.appDir, 'Hello.app')
  world.system.running.add(installed)
  // The App is still closing when the wait ends, and is gone a moment later.
  world.system.quitApp = (appPath) => {
    world.system.running.delete(appPath)
    return Promise.reject(new PandaError('SYSTEM_ERROR', 'Hello.app did not quit.'))
  }

  // Act
  const outcome = await upgradePackages(
    world.installContext({ prompter: fakePrompter(true) }),
    [],
    {
      force: false,
    },
  )

  // Assert
  expect(outcome.failed.map((entry) => [entry.name, entry.code])).toEqual([
    ['hello', 'SYSTEM_ERROR'],
  ])
  expect(world.system.launched).toEqual([installed])
})

test('puts the current App back when the new one cannot be put in place', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'first\n')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  await publishHello(world, '1.1.0', 'second\n')
  // The unpacked App disappears just before it is moved: the step after the current App was set aside fails.
  let calls = 0
  world.system.runningPids = async () => {
    calls += 1
    if (calls === 2) {
      const [work] = await readdir(world.paths.tmpDir)
      await rm(path.join(world.paths.tmpDir, work ?? '', 'staged', 'Hello.app'), {
        recursive: true,
      })
    }
    return []
  }

  // Act
  const failure: unknown = await upgradePackages(world.installContext(), [], { force: false }).then(
    () => undefined,
    (reason: unknown) => reason,
  )

  // Assert
  expect(failure).toBeInstanceOf(Error)
  expect(await installedNote(world)).toBe('first\n')
  expect(await readdir(world.paths.replacedDir)).toEqual([])
  expect((await world.receipts.read('hello'))?.version).toBe('1.0.0')
})

test('keeps the replaced App when the Trash refuses it, and still records the Install', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'from the registry\n')
  const existing = await makeApp(world.paths.appDir, 'Hello.app')
  await writeFile(path.join(existing, 'Contents', 'Resources', 'note.txt'), 'copied by hand\n')
  world.system.trash = () => Promise.reject(new Error('the Trash is not available'))

  // Act
  const outcome = await installPackage(world.installContext(), { name: 'hello' }, { force: true })

  // Assert
  const kept = await exec('/usr/bin/grep', ['-rl', 'copied by hand', world.paths.home])
  expect(kept.stdout.trim()).toMatch(
    /\/replaced\/[^/]+\/Hello\.app\/Contents\/Resources\/note\.txt$/,
  )
  expect(await installedNote(world)).toBe('from the registry\n')
  expect(outcome.status).toBe('installed')
  expect(outcome.warnings).toEqual([
    `Hello.app could not be moved to the Trash; the one that was replaced is kept at ${path.dirname(path.dirname(path.dirname(kept.stdout.trim())))}`,
  ])
  expect((await world.receipts.read('hello'))?.version).toBe('1.0.0')
})

test('asks before replacing a command the user put in place of the installed link', async () => {
  // Arrange
  const world = await createWorld()
  const bin = await makeBin(world.buildDir, 'hello', '#!/bin/sh\necho one\n')
  await world.publish([bin], { version: '0.1.0' })
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const link = path.join(world.paths.binDir, 'hello')
  await rm(link)
  await writeFile(link, '#!/bin/sh\necho mine\n')
  await writeFile(bin, '#!/bin/sh\necho two\n')
  await world.publish([bin])

  // Act
  const outcome = await upgradePackages(world.installContext(), [], { force: false })

  // Assert
  expect(outcome.failed.map((entry) => [entry.name, entry.code])).toEqual([
    ['hello', 'NEEDS_FORCE'],
  ])
  expect(await readFile(link, 'utf8')).toBe('#!/bin/sh\necho mine\n')
})

test('moves a command the user put in place of the installed link to the Trash when forced', async () => {
  // Arrange
  const world = await createWorld()
  const bin = await makeBin(world.buildDir, 'hello', '#!/bin/sh\necho one\n')
  await world.publish([bin], { version: '0.1.0' })
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const link = path.join(world.paths.binDir, 'hello')
  await rm(link)
  await writeFile(link, '#!/bin/sh\necho mine\n')

  // Act
  const outcome = await installPackage(world.installContext(), { name: 'hello' }, { force: true })

  // Assert
  expect(outcome.status).toBe('reinstalled')
  expect(await readFile(path.join(world.paths.trashDir ?? '', 'hello'), 'utf8')).toBe(
    '#!/bin/sh\necho mine\n',
  )
  expect((await exec(link, [])).stdout).toBe('one\n')
})

test('installs again when the file of an installed Bin was deleted by hand', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeBin(world.buildDir, 'hello')], { version: '0.1.0' })
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  await rm(world.paths.packagesDir, { recursive: true })

  // Act
  const outcome = await installPackage(world.installContext(), { name: 'hello' }, { force: false })

  // Assert
  expect(outcome.status).toBe('reinstalled')
  expect((await exec(path.join(world.paths.binDir, 'hello'), [])).stdout).toBe(
    'hello from the bin\n',
  )
})

test('installs although a work folder left behind cannot be removed, and leaves alone what is not its own', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')
  const locked = path.join(world.paths.tmpDir, 'install-abandoned', 'staged', 'Other.app')
  await mkdir(locked, { recursive: true })
  await writeFile(path.join(locked, 'Info.plist'), 'x')
  // Nothing can be unlinked inside a folder without its write bit, so the sweep cannot remove it.
  await chmod(locked, 0o555)
  const notes = path.join(world.paths.tmpDir, 'my-notes')
  await mkdir(notes)
  const old = new Date('2026-11-29T03:00:00Z')
  await utimes(path.join(world.paths.tmpDir, 'install-abandoned'), old, old)
  await utimes(notes, old, old)

  // Act
  const outcome = await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  // The sweep already ran: restore the write bit now so the cleanup can remove the folder,
  // whatever order the hooks run in.
  await chmod(locked, 0o755)

  // Assert
  expect(outcome.status).toBe('installed')
  // The locked work folder was swept as far as possible but not away; the foreign folder was not even tried.
  expect((await readdir(world.paths.tmpDir)).sort()).toEqual(['install-abandoned', 'my-notes'])
})

test('removes the work folder an interrupted Install left behind, but not one that may be in use', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')
  const abandoned = path.join(world.paths.tmpDir, 'install-abandoned')
  const recent = path.join(world.paths.tmpDir, 'install-recent')
  await mkdir(abandoned, { recursive: true })
  await mkdir(recent, { recursive: true })
  await writeFile(path.join(abandoned, 'hello-1.0.0-universal.tar.zst'), 'half a download')
  // The world's clock says 2026-12-02T03:00:00Z: three days before it, and one hour before it.
  await utimes(abandoned, new Date('2026-11-29T03:00:00Z'), new Date('2026-11-29T03:00:00Z'))
  await utimes(recent, new Date('2026-12-02T02:00:00Z'), new Date('2026-12-02T02:00:00Z'))

  // Act
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })

  // Assert
  expect(await readdir(world.paths.tmpDir)).toEqual(['install-recent'])
})

test('finds the archive by its tag and name when the Release was made again by hand', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'still here\n')
  // A Release that was deleted and uploaded again gets new ids; the Manifest still holds the old one.
  for (const release of world.repo.releases) {
    for (const asset of release.assets) asset.id += 5000
  }

  // Act
  const outcome = await installPackage(world.installContext(), { name: 'hello' }, { force: false })

  // Assert
  expect(outcome.status).toBe('installed')
  expect(await installedNote(world)).toBe('still here\n')
})

test('names the missing Release when the archive of an Artifact is gone from the Registry', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')
  world.repo.releases.length = 0

  // Act
  const error = await pandaErrorOf(
    installPackage(world.installContext(), { name: 'hello' }, { force: false }),
  )

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(error.message).toBe(
    'The archive hello-1.0.0-universal.tar.zst is missing from panda-tester/registry.',
  )
  expect(error.hint).toBe(
    'Its Release "hello@1.0.0" may have been deleted. Publish the Package again.',
  )
  expect(await pathExists(path.join(world.paths.appDir, 'Hello.app'))).toBe(false)
})

test('reports that GitHub cannot be reached instead of a bare network error', async () => {
  // Arrange
  const world = await createWorld()
  const unreachable = new Registry(
    REGISTRY,
    new GitHubClient({ token: 'test-token', apiUrl: 'http://127.0.0.1:9' }),
  )

  // Act
  const error = await pandaErrorOf(
    installPackage(
      world.installContext({ registry: unreachable }),
      { name: 'hello' },
      {
        force: false,
      },
    ),
  )

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(error.message.startsWith('Could not reach GitHub: ')).toBe(true)
  expect(error.hint).toBe('Check the network connection and try again.')
})

test('leaves a running App installed when nobody can be asked to quit it for an uninstall', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const installed = path.join(world.paths.appDir, 'Hello.app')
  world.system.running.add(installed)

  // Act
  const error = await pandaErrorOf(
    uninstallPackage(world.installContext(), 'hello', { force: false }),
  )

  // Assert
  expect(error.code).toBe('NEEDS_FORCE')
  expect(error.message).toBe('Hello.app is running.')
  expect(await pathExists(installed)).toBe(true)
  expect(world.system.quit).toEqual([])
})

test('keeps a running App when the user answers no to quitting it for an uninstall', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const installed = path.join(world.paths.appDir, 'Hello.app')
  world.system.running.add(installed)
  const prompter = fakePrompter(false)

  // Act
  const error = await pandaErrorOf(
    uninstallPackage(world.installContext({ prompter }), 'hello', { force: false }),
  )

  // Assert
  expect(error.code).toBe('CANCELLED')
  expect(prompter.asked).toEqual(['Hello.app is running. Quit it to uninstall?'])
  expect(await pathExists(installed)).toBe(true)
  expect((await world.receipts.read('hello'))?.version).toBe('1.0.0')
})

test('quits a running App and uninstalls it when the user answers yes', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  const installed = path.join(world.paths.appDir, 'Hello.app')
  world.system.running.add(installed)

  // Act
  await uninstallPackage(world.installContext({ prompter: fakePrompter(true) }), 'hello', {
    force: false,
  })

  // Assert
  expect(world.system.quit).toEqual([installed])
  expect(world.system.forced).toEqual([false])
  expect(await pathExists(installed)).toBe(false)
  expect(await pathExists(path.join(world.paths.trashDir ?? '', 'Hello.app'))).toBe(true)
})

test('does not replace a command of the same name that Pandabrew did not install when nobody can be asked', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeBin(world.buildDir, 'hello')], { version: '0.1.0' })
  const own = await makeBin(world.paths.binDir, 'hello', '#!/bin/sh\necho mine\n')

  // Act
  const error = await pandaErrorOf(
    installPackage(world.installContext(), { name: 'hello' }, { force: false }),
  )

  // Assert
  expect(error.code).toBe('NEEDS_FORCE')
  expect(await readFile(own, 'utf8')).toBe('#!/bin/sh\necho mine\n')
  expect(await world.receipts.read('hello')).toBe(undefined)
})

test('keeps a command of the same name when the user answers no to replacing it', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeBin(world.buildDir, 'hello')], { version: '0.1.0' })
  const own = await makeBin(world.paths.binDir, 'hello', '#!/bin/sh\necho mine\n')

  // Act
  const error = await pandaErrorOf(
    installPackage(
      world.installContext({ prompter: fakePrompter(false) }),
      { name: 'hello' },
      {
        force: false,
      },
    ),
  )

  // Assert
  expect(error.code).toBe('CANCELLED')
  expect(await readFile(own, 'utf8')).toBe('#!/bin/sh\necho mine\n')
})

test('asks again when an App was started while its upgrade was downloading', async () => {
  // Arrange
  const world = await createWorld()
  await publishHello(world, '1.0.0', 'first\n')
  await installPackage(world.installContext(), { name: 'hello' }, { force: false })
  await publishHello(world, '1.1.0', 'second\n')
  const installed = path.join(world.paths.appDir, 'Hello.app')
  // Not running when the questions are asked, running when the App is about to be replaced.
  let asked = 0
  world.system.runningPids = () => Promise.resolve(asked++ === 0 ? [] : [4242])
  const prompter = fakePrompter(true)

  // Act
  const outcome = await upgradePackages(world.installContext({ prompter }), [], { force: false })

  // Assert
  expect(prompter.asked).toEqual([
    'Hello.app is running. Quit it to continue? It is opened again afterwards.',
  ])
  expect(world.system.quit).toEqual([installed])
  expect(world.system.launched).toEqual([installed])
  expect(outcome.upgraded.map((entry) => entry.status)).toEqual(['upgraded'])
  expect(await installedNote(world)).toBe('second\n')
})

test('keeps the upgraded App in place when the new Artifact renames it only by case', async () => {
  // Arrange
  const world = await createWorld()
  const first = await makeApp(path.join(world.buildDir, 'first'), 'STRATA.app', {
    version: '1.0.0',
  })
  await world.publish([first], { name: 'strata' })
  await installPackage(world.installContext(), { name: 'strata' }, { force: false })
  const second = await makeApp(path.join(world.buildDir, 'second'), 'Strata.app', {
    version: '2.0.0',
  })
  await world.publish([second], { name: 'strata' })

  // Act
  const outcome = await upgradePackages(world.installContext(), [], { force: false })

  // Assert
  expect(outcome.upgraded.map((entry) => entry.artifact)).toEqual(['2.0.0'])
  expect(await readdir(world.paths.appDir)).toEqual(['Strata.app'])
  // The old build went to the Trash; on this volume it answers to both spellings.
  expect((await readdir(world.paths.trashDir ?? '')).length).toBe(1)
})

test('stops with a conflict when another Package owns an App whose name differs only by case', async () => {
  // Arrange
  const world = await createWorld()
  await world.publish([await makeApp(path.join(world.buildDir, 'a'), 'Hello.app')], {
    name: 'alpha',
  })
  await installPackage(world.installContext(), { name: 'alpha' }, { force: false })
  await world.publish([await makeApp(path.join(world.buildDir, 'b'), 'hello.app')], {
    name: 'beta',
  })

  // Act
  const error = await pandaErrorOf(
    installPackage(world.installContext(), { name: 'beta' }, { force: true }),
  )

  // Assert
  expect(error.code).toBe('CONFLICT')
  expect(await readdir(world.paths.appDir)).toEqual(['Hello.app'])
})

test('offers a build that was withdrawn and published again under the same Version', async () => {
  // Arrange
  const world = await createWorld()
  const app = await makeApp(world.buildDir, 'Notes.app', { version: '1.2.0' })
  await world.publish([app], { name: 'notes' })
  await installPackage(world.installContext(), { name: 'notes' }, { force: false })
  // Withdrawn the way the docs say: its Release and its Manifest are deleted. Then the fixed build is published.
  world.repo.releases.length = 0
  world.repo.tags.clear()
  world.repo.files.delete('packages/notes.json')
  await writeFile(path.join(app, 'Contents', 'Resources', 'fix.txt'), 'fixed\n')
  await world.publish([app], { name: 'notes' })

  // Act
  const { outdated } = await findOutdated(world.installContext())
  const outcome = await upgradePackages(world.installContext(), [], { force: false })

  // Assert
  expect(
    outdated.map((entry) => [entry.name, entry.installed.artifact, entry.latest.artifact]),
  ).toEqual([['notes', '1.2.0', '1.2.0']])
  expect(outcome.upgraded.map((entry) => entry.name)).toEqual(['notes'])
  expect(
    await readFile(
      path.join(world.paths.appDir, 'Notes.app', 'Contents', 'Resources', 'fix.txt'),
      'utf8',
    ),
  ).toBe('fixed\n')
})

test('upgrades the other Packages when one of them needs an answer nobody can give', async () => {
  // Arrange
  const world = await createWorld()
  for (const name of ['aaa', 'bbb', 'ccc']) {
    const app = await makeApp(path.join(world.buildDir, name), `${name}.app`, { version: '1.0.0' })
    await world.publish([app], { name })
    await installPackage(world.installContext(), { name }, { force: false })
    await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'second build\n')
    await world.publish([app], { name })
  }
  world.system.running.add(path.join(world.paths.appDir, 'bbb.app'))

  // Act
  const outcome = await upgradePackages(world.installContext(), [], { force: false })

  // Assert
  expect(outcome.upgraded.map((entry) => entry.name)).toEqual(['aaa', 'ccc'])
  expect(outcome.failed).toEqual([
    {
      name: 'bbb',
      code: 'NEEDS_FORCE',
      message: 'bbb.app is running.',
      hint: 'Quit bbb.app and run the command again. --force quits it for you, and ends it if it stays open.',
    },
  ])
  expect((await world.receipts.read('bbb'))?.revision).toBe(0)
})

test('upgrades the rest and says to update Pandabrew when the Manifest of one Package cannot be read', async () => {
  // Arrange
  const world = await createWorld()
  for (const name of ['aaa', 'bbb']) {
    const app = await makeApp(path.join(world.buildDir, name), `${name}.app`, { version: '1.0.0' })
    await world.publish([app], { name })
    await installPackage(world.installContext(), { name }, { force: false })
    await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'second build\n')
    await world.publish([app], { name })
  }
  // A value a later Pandabrew might write and this one does not know.
  const manifest = world.repo.files.get('packages/aaa.json') ?? ''
  world.repo.files.set('packages/aaa.json', manifest.replaceAll('"universal"', '"arm64e"'))

  // Act
  const outcome = await upgradePackages(world.installContext(), [], { force: false })
  const report = await findOutdated(world.installContext())

  // Assert
  expect(outcome.upgraded.map((entry) => entry.name)).toEqual(['bbb'])
  expect(outcome.failed.map((entry) => [entry.name, entry.code, entry.hint])).toEqual([
    [
      'aaa',
      'INVALID_MANIFEST',
      'It may have been written by a newer Pandabrew. Run `panda update`.',
    ],
  ])
  expect(report.skipped.map((entry) => entry.name)).toEqual(['aaa'])
  expect(report.skipped[0]?.reason.endsWith('Run `panda update`.')).toBe(true)
})

import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { expect, test } from 'vite-plus/test'

import { pandaErrorOf } from '../../../tests/support/errors.ts'
import { machOHeader, makeApp, makeBin, tempDir } from '../../../tests/support/fixtures.ts'
import { PandaError } from '../../core/errors.ts'
import { exec } from '../../core/exec.ts'
import { createArchive, extractArchive } from './archive.ts'
import { readAppInfo } from './bundle.ts'
import { digestTree, sha256File } from './digest.ts'
import { inspectSources } from './inspect.ts'
import { combineArchs, readMachOArchs } from './macho.ts'

test('reads the Version, bundle identifier and main executable of an App', async () => {
  // Arrange
  const dir = await tempDir()
  const app = await makeApp(dir, 'Hello.app', {
    version: '2.3.1',
    bundleId: 'io.example.hello',
    executable: 'hello-bin',
  })

  // Act
  const info = await readAppInfo(app)

  // Assert
  expect(info).toEqual({
    bundleId: 'io.example.hello',
    version: '2.3.1',
    executable: path.join(app, 'Contents', 'MacOS', 'hello-bin'),
  })
})

test('reports no Version for an App whose Info.plist has none', async () => {
  // Arrange
  const dir = await tempDir()
  const app = await makeApp(dir, 'Hello.app', { version: undefined })

  // Act
  const info = await readAppInfo(app)

  // Assert
  expect(info.version).toBe(undefined)
})

test('rejects a folder named .app that has no Info.plist', async () => {
  // Arrange
  const dir = await tempDir()
  const notAnApp = path.join(dir, 'Empty.app')
  await mkdir(notAnApp)

  // Act
  const error = await pandaErrorOf(readAppInfo(notAnApp))

  // Assert
  expect(error.code).toBe('INVALID_INPUT')
  expect(error.message).toBe(`${notAnApp} is not an app bundle: it has no Contents/Info.plist.`)
})

test('recognises an Apple silicon binary', async () => {
  // Arrange
  const dir = await tempDir()
  const bin = await makeBin(dir, 'tool', machOHeader(['arm64']))

  // Act
  const archs = await readMachOArchs(bin)

  // Assert
  expect(archs).toEqual(['arm64'])
})

test('recognises an Intel binary', async () => {
  // Arrange
  const dir = await tempDir()
  const bin = await makeBin(dir, 'tool', machOHeader(['x64']))

  // Act
  const archs = await readMachOArchs(bin)

  // Assert
  expect(archs).toEqual(['x64'])
})

test('recognises both architectures of a universal binary', async () => {
  // Arrange
  const dir = await tempDir()
  const bin = await makeBin(dir, 'tool', machOHeader(['x64', 'arm64']))

  // Act
  const archs = await readMachOArchs(bin)

  // Assert
  expect(archs).toEqual(['arm64', 'x64'])
})

test('treats a shell script as tied to no architecture', async () => {
  // Arrange
  const dir = await tempDir()
  const script = await makeBin(dir, 'tool', '#!/bin/sh\necho hi\n')

  // Act
  const archs = await readMachOArchs(script)

  // Assert
  expect(archs).toBe(undefined)
})

test('does not mistake a Java class file for a universal binary', async () => {
  // Arrange
  const dir = await tempDir()
  const classFile = await makeBin(dir, 'Main.class', Buffer.from('cafebabe00000041', 'hex'))

  // Act
  const archs = await readMachOArchs(classFile)

  // Assert
  expect(archs).toBe(undefined)
})

test('marks an Artifact arm64 when one of its binaries runs on Apple silicon only', () => {
  // Arrange
  const executables: ('arm64' | 'x64')[][] = [['arm64'], ['arm64', 'x64']]

  // Act
  const arch = combineArchs(executables)

  // Assert
  expect(arch).toBe('arm64')
})

test('marks an Artifact universal when it holds only scripts', () => {
  // Arrange
  const executables = [undefined, undefined]

  // Act
  const arch = combineArchs(executables)

  // Assert
  expect(arch).toBe('universal')
})

test('refuses an Artifact that mixes an Apple silicon binary with an Intel one', () => {
  // Arrange
  const executables: ('arm64' | 'x64')[][] = [['arm64'], ['x64']]

  // Act
  let error: unknown
  try {
    combineArchs(executables)
  } catch (caught) {
    error = caught
  }

  // Assert
  expect(error).toBeInstanceOf(PandaError)
  expect((error as PandaError).message).toBe(
    'The executables share no architecture that a Mac can run.',
  )
})

test('gives two copies of the same App the same digest, whatever their timestamps', async () => {
  // Arrange
  const first = await makeApp(await tempDir('a'), 'Hello.app')
  const second = await makeApp(await tempDir('b'), 'Hello.app')
  const lastYear = new Date('2025-12-02T03:00:00Z')
  await utimes(path.join(second, 'Contents', 'Info.plist'), lastYear, lastYear)
  await utimes(second, lastYear, lastYear)

  // Act
  const digests = [await digestTree([first]), await digestTree([second])]

  // Assert
  expect(digests[0]?.digest).toBe(digests[1]?.digest)
  expect(digests[0]?.fileCount).toBe(3)
})

test('changes the digest when one byte of a file changes', async () => {
  // Arrange
  const app = await makeApp(await tempDir(), 'Hello.app')
  const before = await digestTree([app])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'bamboo!\n')

  // Act
  const after = await digestTree([app])

  // Assert
  expect(after.digest).not.toBe(before.digest)
})

test('changes the digest when a file loses its executable bit', async () => {
  // Arrange
  const app = await makeApp(await tempDir(), 'Hello.app')
  const before = await digestTree([app])
  await chmod(path.join(app, 'Contents', 'MacOS', 'hello'), 0o644)

  // Act
  const after = await digestTree([app])

  // Assert
  expect(after.digest).not.toBe(before.digest)
})

test('changes the digest when a symlink points somewhere else', async () => {
  // Arrange
  const app = await makeApp(await tempDir(), 'Hello.app')
  const link = path.join(app, 'Contents', 'Current')
  await symlink('Resources', link)
  const before = await digestTree([app])
  await rm(link)
  await symlink('MacOS', link)

  // Act
  const after = await digestTree([app])

  // Assert
  expect(after.digest).not.toBe(before.digest)
})

test('gives the same digest whatever order the Apps and Bins are listed in', async () => {
  // Arrange
  const dir = await tempDir()
  const app = await makeApp(dir, 'Hello.app')
  const bin = await makeBin(dir, 'hello')

  // Act
  const forward = await digestTree([app, bin])
  const backward = await digestTree([bin, app])

  // Assert
  expect(forward.digest).toBe(backward.digest)
})

test('restores an App from its archive with the same files, executable bits and symlinks', async () => {
  // Arrange
  const source = await tempDir('source')
  const app = await makeApp(source, 'Hello.app')
  await symlink('Resources', path.join(app, 'Contents', 'Current'))
  const archive = path.join(await tempDir('archive'), 'hello.tar.zst')
  const destination = await tempDir('destination')

  // Act
  await createArchive([app], archive)
  const names = await extractArchive(archive, destination)

  // Assert
  const restored = path.join(destination, 'Hello.app')
  expect(names).toEqual(['Hello.app'])
  expect((await digestTree([restored])).digest).toBe((await digestTree([app])).digest)
  expect((await lstat(path.join(restored, 'Contents', 'Current'))).isSymbolicLink()).toBe(true)
  expect(await readFile(path.join(restored, 'Contents', 'MacOS', 'hello'), 'utf8')).toBe(
    '#!/bin/sh\necho "hello from the app"\n',
  )
})

test('puts an App and a Bin from different folders side by side at the root of the archive', async () => {
  // Arrange
  const app = await makeApp(await tempDir('apps'), 'Hello.app')
  const bin = await makeBin(await tempDir('bins'), 'hello')
  const archive = path.join(await tempDir('archive'), 'hello.tar.zst')
  const destination = await tempDir('destination')

  // Act
  await createArchive([app, bin], archive)
  const names = await extractArchive(archive, destination)

  // Assert
  expect(names).toEqual(['Hello.app', 'hello'])
})

test('reports the size and SHA-256 of the archive it wrote', async () => {
  // Arrange
  const bin = await makeBin(await tempDir('bins'), 'hello')
  const archive = path.join(await tempDir('archive'), 'hello.tar.zst')

  // Act
  const info = await createArchive([bin], archive)

  // Assert
  expect(info.size).toBe((await lstat(archive)).size)
  expect(info.sha256).toBe(await sha256File(archive))
})

test('keeps extended attributes of a file through the archive', async () => {
  // Arrange
  const bin = await makeBin(await tempDir('bins'), 'hello')
  await exec('/usr/bin/xattr', ['-w', 'io.pandabrew.test', 'bamboo', bin])
  const archive = path.join(await tempDir('archive'), 'hello.tar.zst')
  const destination = await tempDir('destination')

  // Act
  await createArchive([bin], archive)
  await extractArchive(archive, destination)

  // Assert
  const attribute = await exec('/usr/bin/xattr', [
    '-p',
    'io.pandabrew.test',
    path.join(destination, 'hello'),
  ])
  expect(attribute.stdout.trim()).toBe('bamboo')
})

test('installs from an archive whose tar stream is padded past its end marker', async () => {
  // Arrange
  // bsdtar stops reading at the end marker; a blocking factor of 2048 leaves about 1 MB of zero
  // padding after it, more than a pipe holds, so the rest can never be written to tar.
  const bin = await makeBin(await tempDir('bins'), 'hello')
  const dir = await tempDir('archive')
  const tarball = path.join(dir, 'hello.tar')
  await exec('/usr/bin/tar', ['-b', '2048', '-cf', tarball, '-C', path.dirname(bin), './hello'])
  const archive = path.join(dir, 'hello.tar.zst')
  await writeFile(archive, zstdCompressSync(await readFile(tarball)))
  const destination = await tempDir('destination')

  // Act
  const names = await extractArchive(archive, destination)

  // Assert
  expect(names).toEqual(['hello'])
})

test('fails with a clear error when the archive file is not an archive', async () => {
  // Arrange
  const archive = path.join(await tempDir('archive'), 'broken.tar.zst')
  await writeFile(archive, 'this is not zstd')
  const destination = await tempDir('destination')

  // Act
  const error = await pandaErrorOf(extractArchive(archive, destination))

  // Assert
  expect(error.code).toBe('SYSTEM_ERROR')
})

test('sorts the given paths into Apps and Bins and reads the Version of the App', async () => {
  // Arrange
  const dir = await tempDir()
  const app = await makeApp(dir, 'Hello.app', { version: '1.4.0' })
  const bin = await makeBin(path.join(dir, 'bin'), 'hello')

  // Act
  const sources = await inspectSources([app, bin])

  // Assert
  expect(sources.apps).toEqual([{ name: 'Hello.app', path: app, version: '1.4.0' }])
  expect(sources.bins).toEqual([{ name: 'hello', path: bin }])
  expect(sources.arch).toBe('universal')
})

test('records the architecture of an App from its main executable', async () => {
  // Arrange
  const app = await makeApp(await tempDir(), 'Hello.app', { content: machOHeader(['arm64']) })

  // Act
  const sources = await inspectSources([app])

  // Assert
  expect(sources.arch).toBe('arm64')
})

test('refuses to publish a path that does not exist', async () => {
  // Arrange
  const missing = path.join(await tempDir(), 'Nope.app')

  // Act
  const error = await pandaErrorOf(inspectSources([missing]))

  // Assert
  expect(error.code).toBe('INVALID_INPUT')
  expect(error.message).toBe(`${missing} does not exist.`)
})

test('refuses to publish a file that is not executable and says how to fix it', async () => {
  // Arrange
  const file = path.join(await tempDir(), 'notes.txt')
  await writeFile(file, 'notes')

  // Act
  const error = await pandaErrorOf(inspectSources([file]))

  // Assert
  expect(error.code).toBe('INVALID_INPUT')
  expect(error.message).toBe(`${file} is not executable.`)
  expect(error.hint).toBe(`Run \`chmod +x ${file}\` first.`)
})

test('refuses to publish a plain folder', async () => {
  // Arrange
  const folder = path.join(await tempDir(), 'build')
  await mkdir(folder)

  // Act
  const error = await pandaErrorOf(inspectSources([folder]))

  // Assert
  expect(error.code).toBe('INVALID_INPUT')
  expect(error.message).toBe(`${folder} is neither an App (.app) nor an executable file.`)
})

test('refuses two Bins with the same file name from different folders', async () => {
  // Arrange
  const first = await makeBin(await tempDir('a'), 'hello')
  const second = await makeBin(await tempDir('b'), 'hello')

  // Act
  const error = await pandaErrorOf(inspectSources([first, second]))

  // Assert
  expect(error.code).toBe('INVALID_INPUT')
  expect(error.message).toBe(
    '"hello" is given twice. Every App and Bin of a Package needs its own name.',
  )
})

test('refuses to publish when no path is given', async () => {
  // Arrange
  const noPaths: string[] = []

  // Act
  const error = await pandaErrorOf(inspectSources(noPaths))

  // Assert
  expect(error.code).toBe('INVALID_INPUT')
})

test('packs an App whose name starts with @, which tar would read as an archive to include', async () => {
  // Arrange
  const app = await makeApp(await tempDir('build'), '@Hello.app')
  const archive = path.join(await tempDir('archive'), 'hello.tar.zst')
  const restored = await tempDir('restored')

  // Act
  await createArchive([app], archive)
  const entries = await extractArchive(archive, restored)

  // Assert
  expect(entries).toEqual(['@Hello.app'])
  const contents = await readdir(path.join(restored, '@Hello.app', 'Contents'))
  expect(contents.sort((a, b) => a.localeCompare(b))).toEqual(['Info.plist', 'MacOS', 'Resources'])
})

test('refuses to publish an App whose name starts with a dash', async () => {
  // Arrange
  const app = await makeApp(await tempDir(), '-Hello.app')

  // Act
  const error = await pandaErrorOf(inspectSources([app]))

  // Assert
  expect(error.code).toBe('INVALID_INPUT')
  expect(error.message).toBe(
    '"-Hello.app" starts with a dash or a dot; rename the App to publish it.',
  )
})

test('refuses to publish an App whose name starts with a dot', async () => {
  // Arrange
  const app = await makeApp(await tempDir(), '.Hello.app')

  // Act
  const error = await pandaErrorOf(inspectSources([app]))

  // Assert
  expect(error.code).toBe('INVALID_INPUT')
  expect(error.message).toBe(
    '".Hello.app" starts with a dash or a dot; rename the App to publish it.',
  )
})

test('refuses to publish a Bin whose name tar or a shell could read as something else', async () => {
  // Arrange
  const bin = await makeBin(await tempDir(), '-rf')

  // Act
  const error = await pandaErrorOf(inspectSources([bin]))

  // Assert
  expect(error.code).toBe('INVALID_INPUT')
})

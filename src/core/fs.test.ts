import { randomBytes } from 'node:crypto'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { expect, test } from 'vite-plus/test'

import { pandaErrorOf } from '../../tests/support/errors.ts'
import { makeApp, tempDir } from '../../tests/support/fixtures.ts'
import { exec } from './exec.ts'
import { movePath, pathExists } from './fs.ts'

/**
 * Runs a test body with a small disk image mounted, which is a second volume: a move onto it
 * cannot be a rename. The image is unmounted before the body's result is handed back, so no
 * cleanup hook has to run in a particular order.
 */
async function withSmallVolume<T>(
  megabytes: number,
  body: (volume: string) => Promise<T>,
): Promise<T> {
  const dir = await tempDir('volume')
  const image = path.join(dir, 'small.dmg')
  const volume = path.join(dir, 'mounted')
  await mkdir(volume)
  // Every exit code is checked: a volume that never mounted would let a move pass as a plain rename.
  const created = await exec('/usr/bin/hdiutil', [
    'create',
    '-size',
    `${megabytes}m`,
    '-fs',
    'HFS+',
    '-volname',
    'small',
    image,
  ])
  if (created.code !== 0) throw new Error(`hdiutil create failed: ${created.stderr.trim()}`)
  const attached = await exec('/usr/bin/hdiutil', [
    'attach',
    '-nobrowse',
    '-mountpoint',
    volume,
    image,
  ])
  if (attached.code !== 0) throw new Error(`hdiutil attach failed: ${attached.stderr.trim()}`)
  try {
    return await body(volume)
  } finally {
    // `hdiutil detach` is deprecated; a volume left mounted would leak into later tests.
    const ejected = await exec('/usr/sbin/diskutil', ['eject', volume])
    if (ejected.code !== 0) throw new Error(`diskutil eject failed: ${ejected.stderr.trim()}`)
  }
}

test('moves an App to another volume with every file', async () => {
  // Arrange
  const app = await makeApp(await tempDir('source'), 'Hello.app')

  // Act
  const moved = await withSmallVolume(12, async (volume) => {
    await movePath(app, path.join(volume, 'Hello.app'))
    return readdir(path.join(volume, 'Hello.app', 'Contents'))
  })

  // Assert
  expect(moved.sort((a, b) => a.localeCompare(b))).toEqual(['Info.plist', 'MacOS', 'Resources'])
  expect(await pathExists(app)).toBe(false)
})

test('moves an App to an HFS+ volume when one of its files has a precomposed name', async () => {
  // Arrange
  const app = await makeApp(await tempDir('source'), 'Hello.app')
  // Precomposed kana, as a keyboard types them; HFS+ gives the name back decomposed.
  const name = 'パンダ.txt'
  await writeFile(path.join(app, 'Contents', 'Resources', name), 'panda\n')

  // Act
  const moved = await withSmallVolume(12, async (volume) => {
    await movePath(app, path.join(volume, 'Hello.app'))
    return readdir(path.join(volume, 'Hello.app', 'Contents', 'Resources'))
  })

  // Assert
  expect(moved.map((entry) => entry.normalize('NFC')).sort()).toEqual(['note.txt', name])
  expect(await pathExists(app)).toBe(false)
})

test('keeps an App where it was when the copy to another volume did not finish', async () => {
  // Arrange
  const app = await makeApp(await tempDir('source'), 'Hello.app')
  const payload = path.join(app, 'Contents', 'Resources', 'payload.bin')
  await writeFile(payload, randomBytes(20 * 1024 * 1024))

  // Act
  const { error, leftBehind } = await withSmallVolume(12, async (volume) => ({
    error: await pandaErrorOf(movePath(app, path.join(volume, 'Hello.app'))),
    leftBehind: await pathExists(path.join(volume, 'Hello.app')),
  }))

  // Assert
  expect(error.code).toBe('SYSTEM_ERROR')
  expect(error.hint).toBe('Check the free space on that volume.')
  expect(await pathExists(payload)).toBe(true)
  expect(leftBehind).toBe(false)
})

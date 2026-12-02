import { randomBytes } from 'node:crypto'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { expect, onTestFinished, test } from 'vite-plus/test'

import { pandaErrorOf } from '../../tests/support/errors.ts'
import { makeApp, tempDir } from '../../tests/support/fixtures.ts'
import { exec } from './exec.ts'
import { movePath, pathExists } from './fs.ts'

/** Mounts a small disk image, which is a second volume: a move onto it cannot be a rename. */
async function mountSmallVolume(megabytes: number): Promise<string> {
  const dir = await tempDir('volume')
  const image = path.join(dir, 'small.dmg')
  const volume = path.join(dir, 'mounted')
  await mkdir(volume)
  await exec('/usr/bin/hdiutil', [
    'create',
    '-size',
    `${megabytes}m`,
    '-fs',
    'HFS+',
    '-volname',
    'small',
    image,
  ])
  await exec('/usr/bin/hdiutil', ['attach', '-nobrowse', '-mountpoint', volume, image])
  onTestFinished(async () => {
    await exec('/usr/bin/hdiutil', ['detach', '-force', volume])
  })
  return volume
}

test('moves an App to another volume with every file', async () => {
  // Arrange
  const volume = await mountSmallVolume(12)
  const app = await makeApp(await tempDir('source'), 'Hello.app')

  // Act
  await movePath(app, path.join(volume, 'Hello.app'))

  // Assert
  expect(await readdir(path.join(volume, 'Hello.app', 'Contents'))).toEqual([
    'Info.plist',
    'MacOS',
    'Resources',
  ])
  expect(await pathExists(app)).toBe(false)
})

test('keeps an App where it was when the copy to another volume did not finish', async () => {
  // Arrange
  const volume = await mountSmallVolume(12)
  const app = await makeApp(await tempDir('source'), 'Hello.app')
  const payload = path.join(app, 'Contents', 'Resources', 'payload.bin')
  await writeFile(payload, randomBytes(20 * 1024 * 1024))

  // Act
  const error = await pandaErrorOf(movePath(app, path.join(volume, 'Hello.app')))

  // Assert
  expect(error.code).toBe('SYSTEM_ERROR')
  expect(error.hint).toBe('Check the free space on that volume.')
  expect(await pathExists(payload)).toBe(true)
  expect(await pathExists(path.join(volume, 'Hello.app'))).toBe(false)
})

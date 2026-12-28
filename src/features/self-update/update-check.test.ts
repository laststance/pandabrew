import { utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { expect, test } from 'vite-plus/test'

import { tempDir } from '../../../tests/support/fixtures.ts'
import { isUpdateCheckRecent, recordUpdateCheck } from './update-check.ts'

test('looks for a newer Pandabrew again 24 hours after the last check, not before', async () => {
  // Arrange
  const file = path.join(await tempDir('update-check'), 'last-update-check')
  await writeFile(file, '')
  const checkedAt = new Date('2026-12-28T00:00:00.000Z')
  await utimes(file, checkedAt, checkedAt)

  // Act
  const justBefore = await isUpdateCheckRecent(file, new Date('2026-12-28T23:59:59.000Z'))
  const dayLater = await isUpdateCheckRecent(file, new Date('2026-12-29T00:00:00.000Z'))

  // Assert
  expect(justBefore).toBe(true)
  expect(dayLater).toBe(false)
})

test('looks for a newer Pandabrew when it never did or the recorded time lies in the future', async () => {
  // Arrange
  const dir = await tempDir('update-check')
  const missing = path.join(dir, 'missing')
  const future = path.join(dir, 'last-update-check')
  await writeFile(future, '')
  const wrongClock = new Date('2027-06-01T00:00:00.000Z')
  await utimes(future, wrongClock, wrongClock)

  // Act
  const never = await isUpdateCheckRecent(missing, new Date('2026-12-28T00:00:00.000Z'))
  const fromTheFuture = await isUpdateCheckRecent(future, new Date('2026-12-28T00:00:00.000Z'))

  // Assert
  expect(never).toBe(false)
  expect(fromTheFuture).toBe(false)
})

test('records a check on a Mac that has no Pandabrew folder yet', async () => {
  // Arrange
  const file = path.join(
    await tempDir('update-check'),
    '.config',
    '.pandabrew',
    'last-update-check',
  )

  // Act
  await recordUpdateCheck(file)

  // Assert
  expect(await isUpdateCheckRecent(file)).toBe(true)
})

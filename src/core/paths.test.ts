import { expect, test } from 'vite-plus/test'

import { resolvePaths } from './paths.ts'

test('keeps settings, Receipts and Bins in ~/.config/.pandabrew, not directly in the home folder', () => {
  // Arrange
  const homeDir = '/Users/panda'

  // Act
  const paths = resolvePaths({}, homeDir)

  // Assert
  expect(paths.home).toBe('/Users/panda/.config/.pandabrew')
  expect(paths.configFile).toBe('/Users/panda/.config/.pandabrew/config.json')
  expect(paths.receiptsDir).toBe('/Users/panda/.config/.pandabrew/receipts')
  expect(paths.packagesDir).toBe('/Users/panda/.config/.pandabrew/packages')
  expect(paths.tmpDir).toBe('/Users/panda/.config/.pandabrew/tmp')
  expect(paths.replacedDir).toBe('/Users/panda/.config/.pandabrew/replaced')
})

test('keeps everything in the folder that PANDABREW_HOME names', () => {
  // Arrange
  const env = { PANDABREW_HOME: '/Volumes/bamboo/panda' }

  // Act
  const paths = resolvePaths(env, '/Users/panda')

  // Assert
  expect(paths.home).toBe('/Volumes/bamboo/panda')
  expect(paths.configFile).toBe('/Volumes/bamboo/panda/config.json')
})

import { expect, test } from 'vite-plus/test'

import { pandaErrorOf } from '../../../tests/support/errors.ts'
import { findToken } from './token.ts'

test('takes PANDABREW_GITHUB_TOKEN before GH_TOKEN, GITHUB_TOKEN and the GitHub CLI', async () => {
  // Arrange
  const env = { PANDABREW_GITHUB_TOKEN: 'first', GH_TOKEN: 'second', GITHUB_TOKEN: 'third' }

  // Act
  const found = await findToken(env, () => Promise.resolve('fourth'))

  // Assert
  expect(found).toEqual({ token: 'first', source: 'PANDABREW_GITHUB_TOKEN' })
})

test('takes GH_TOKEN before GITHUB_TOKEN when Pandabrew has no token of its own', async () => {
  // Arrange
  const env = { GH_TOKEN: 'second', GITHUB_TOKEN: 'third' }

  // Act
  const found = await findToken(env, () => Promise.resolve('fourth'))

  // Assert
  expect(found).toEqual({ token: 'second', source: 'GH_TOKEN' })
})

test('skips a variable that is set but blank', async () => {
  // Arrange
  const env = { PANDABREW_GITHUB_TOKEN: '  ', GH_TOKEN: '', GITHUB_TOKEN: ' third\n' }

  // Act
  const found = await findToken(env, () => Promise.resolve('fourth'))

  // Assert
  expect(found).toEqual({ token: 'third', source: 'GITHUB_TOKEN' })
})

test('asks the GitHub CLI when no variable holds a token', async () => {
  // Arrange
  const env = {}

  // Act
  const found = await findToken(env, () => Promise.resolve('fourth'))

  // Assert
  expect(found).toEqual({ token: 'fourth', source: 'gh auth token' })
})

test('says how to log in when no token is set and the GitHub CLI has none', async () => {
  // Arrange
  const env = {}

  // Act
  const error = await pandaErrorOf(findToken(env, () => Promise.resolve(undefined)))

  // Assert
  expect(error.code).toBe('NO_TOKEN')
  expect(error.hint).toBe(
    'Run `gh auth login`, or set PANDABREW_GITHUB_TOKEN to a token that can read the Registry.',
  )
})

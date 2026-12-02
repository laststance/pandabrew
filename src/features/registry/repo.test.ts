import { expect, test } from 'vite-plus/test'

import { PandaError } from '../../core/errors.ts'
import { parseRepoName } from './repo.ts'

test('reads owner/repo', () => {
  // Arrange
  const input = 'laststance/pandabrew-registry'

  // Act
  const repo = parseRepoName(input)

  // Assert
  expect(repo).toEqual({ owner: 'laststance', name: 'pandabrew-registry' })
})

test('reads the web address of a repository, with or without .git', () => {
  // Arrange
  const inputs = [
    'https://github.com/laststance/pandabrew-registry',
    'https://github.com/laststance/pandabrew-registry.git',
    'https://github.com/laststance/pandabrew-registry/',
  ]

  // Act
  const repos = inputs.map(parseRepoName)

  // Assert
  expect(repos).toEqual([
    { owner: 'laststance', name: 'pandabrew-registry' },
    { owner: 'laststance', name: 'pandabrew-registry' },
    { owner: 'laststance', name: 'pandabrew-registry' },
  ])
})

test('reads the SSH address that git clone uses', () => {
  // Arrange
  const input = 'git@github.com:laststance/pandabrew-registry.git'

  // Act
  const repo = parseRepoName(input)

  // Assert
  expect(repo).toEqual({ owner: 'laststance', name: 'pandabrew-registry' })
})

test('refuses a name without an owner and shows the form to write', () => {
  // Arrange
  const input = 'pandabrew-registry'

  // Act
  let error: unknown
  try {
    parseRepoName(input)
  } catch (caught) {
    error = caught
  }

  // Assert
  expect(error).toBeInstanceOf(PandaError)
  expect((error as PandaError).code).toBe('INVALID_INPUT')
  expect((error as PandaError).message).toBe('"pandabrew-registry" is not a GitHub repository.')
})

test('refuses a path that would reach another part of the GitHub API', () => {
  // Arrange
  const input = 'laststance/../orgs'

  // Act
  let error: unknown
  try {
    parseRepoName(input)
  } catch (caught) {
    error = caught
  }

  // Assert
  expect(error).toBeInstanceOf(PandaError)
})

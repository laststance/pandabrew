import { expect, test } from 'vite-plus/test'

import { PandaError } from './errors.ts'
import { clampIdleTimeout, createIdleGuard, toDownloadError } from './idle.ts'

test('clamps idle timeouts into a positive millisecond range and defaults invalid values', () => {
  // Arrange
  const inputs = [undefined, Number.NaN, 0, -5, 0.5, 250.9, 2_147_484_647]

  // Act
  const results = inputs.map((value) => clampIdleTimeout(value))

  // Assert
  expect(results).toEqual([60_000, 60_000, 60_000, 60_000, 1, 250, 2_147_483_647])
})

test('wraps stream interruptions into GITHUB_ERROR while preserving PandaError and idle timeouts', () => {
  // Arrange
  const guard = createIdleGuard(60_000, 'download')
  const existing = new PandaError('CHECKSUM_MISMATCH', 'bad hash')

  // Act
  let wrapped: PandaError
  let preserved: PandaError
  try {
    wrapped = toDownloadError(guard, new Error('socket reset'))
    preserved = toDownloadError(guard, existing)
  } finally {
    guard.dispose()
  }

  // Assert
  expect(wrapped.code).toBe('GITHUB_ERROR')
  expect(wrapped.message).toBe('The download was interrupted: socket reset')
  expect(preserved).toBe(existing)
})

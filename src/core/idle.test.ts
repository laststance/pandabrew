import { expect, test } from 'vite-plus/test'

import { clampIdleTimeout } from './idle.ts'

test('clamps idle timeouts into a positive millisecond range and defaults invalid values', () => {
  // Arrange
  const inputs = [undefined, Number.NaN, 0, -5, 0.5, 250.9, 2_147_484_647]

  // Act
  const results = inputs.map((value) => clampIdleTimeout(value))

  // Assert
  expect(results).toEqual([60_000, 60_000, 60_000, 60_000, 1, 250, 2_147_483_647])
})

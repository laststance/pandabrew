import { expect, test } from 'vite-plus/test'

import { exec } from './exec.ts'

test('resolves promptly on timeout even when a child spawns a descendant holding stdout open', async () => {
  // Arrange
  const start = Date.now()

  // Act
  const result = await exec('/bin/sh', ['-c', 'sleep 30 & wait'], { timeoutMs: 150 })
  const elapsedMs = Date.now() - start

  // Assert
  expect(result.code).toBe(-1)
  expect(elapsedMs).toBeLessThan(2_000)
})

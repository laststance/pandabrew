import { PandaError } from '../../src/core/errors.ts'

/**
 * Waits for a promise that is expected to fail with a `PandaError` and returns that error.
 *
 * Tests assert on its `code`, `message` and `hint`. Anything else — a success or another
 * kind of error — fails the test here, with a message that says what happened instead.
 *
 * @param promise - The operation under test.
 * @returns The `PandaError` it rejected with.
 */
export async function pandaErrorOf(promise: Promise<unknown>): Promise<PandaError> {
  const outcome = await promise.then(
    (value: unknown) => ({ resolved: value }),
    (reason: unknown) => ({ rejected: reason }),
  )
  if ('rejected' in outcome && outcome.rejected instanceof PandaError) return outcome.rejected
  throw new Error(`expected a PandaError, got ${JSON.stringify(outcome)}`)
}

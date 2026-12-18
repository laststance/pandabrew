import { PandaError, errorMessage } from './errors.ts'

const DEFAULT_IDLE_TIMEOUT_MS = 60_000
/** Maximum delay Node.js `setTimeout` accepts without overflowing to 1ms. */
const MAX_IDLE_TIMEOUT_MS = 2_147_483_647

/** A watchdog that aborts a streaming transfer after `timeoutMs` without progress. */
export type IdleGuard = {
  readonly signal: AbortSignal
  /** Resets the idle countdown after bytes move or headers arrive. */
  touch(): void
  /** True once the watchdog itself aborted the transfer. */
  timedOut(): boolean
  /** The user-facing error explaining that the transfer stalled. */
  error(): PandaError
  /** Stops the timer so nothing keeps the event loop alive. */
  dispose(): void
}

/**
 * Starts an idle-timeout watchdog for one upload or download transfer.
 *
 * Unlike `AbortSignal.timeout`, the timer resets every time `touch()` is called, so a
 * large Artifact on a slow connection finishes while a silently stalled socket aborts.
 * Used by `GitHubClient` transfers and standalone binary self-updates.
 *
 * @param timeoutMs - Maximum silent gap between chunks or response arrival.
 * @param operation - Shown in the timeout message.
 * @returns The watchdog controls; callers must call `dispose()` in a `finally` block.
 *
 * @example
 * ```ts
 * const guard = createIdleGuard(clampIdleTimeout(timeoutMs), 'download')
 * try {
 *   // stream with guard.signal and call guard.touch() on every chunk
 * } finally {
 *   guard.dispose()
 * }
 * ```
 */
export function createIdleGuard(timeoutMs: number, operation: 'upload' | 'download'): IdleGuard {
  const controller = new AbortController()
  let expired = false
  let disposed = false
  const duration = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`
  const stallError = new PandaError(
    'GITHUB_ERROR',
    `The ${operation} stalled with no progress for ${duration}.`,
    { hint: 'Check the network connection and try again.' },
  )

  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (): void => {
    if (expired || disposed) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      expired = true
      controller.abort(stallError)
    }, timeoutMs)
  }
  arm()

  return {
    signal: controller.signal,
    touch: arm,
    timedOut: () => expired,
    error: () => stallError,
    dispose() {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
    },
  }
}

/**
 * Clamps an optional idle timeout into Node.js's safe positive 32-bit timer range.
 *
 * Prevents invalid or oversized values from disabling the watchdog or overflowing
 * `setTimeout` into an immediate 1ms abort.
 *
 * @param timeoutMs - Configured timeout in milliseconds, or `undefined` for the default.
 * @returns A positive integer delay safe to pass to `setTimeout`.
 *
 * @example
 * ```ts
 * const delay = clampIdleTimeout(options.idleTimeoutMs)
 * ```
 */
export function clampIdleTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_IDLE_TIMEOUT_MS
  }
  return Math.min(Math.max(1, Math.trunc(timeoutMs)), MAX_IDLE_TIMEOUT_MS)
}

/**
 * Turns a failed streaming download error into the appropriate `PandaError`.
 *
 * Prefers the watchdog's stall error when the idle guard triggered, preserves existing
 * `PandaError` instances, and wraps raw stream interruptions as `GITHUB_ERROR`.
 *
 * @param guard - The idle watchdog attached to the download stream.
 * @param error - The error caught during download or streaming.
 * @returns The `PandaError` to rethrow.
 */
export function toDownloadError(guard: IdleGuard, error: unknown): PandaError {
  if (guard.timedOut()) return guard.error()
  if (error instanceof PandaError) return error
  return new PandaError('GITHUB_ERROR', `The download was interrupted: ${errorMessage(error)}`, {
    cause: error,
  })
}

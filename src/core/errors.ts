/**
 * Every reason a Pandabrew operation can fail. The docs list them (`website/content/docs/commands.mdx`),
 * and a test keeps that list and this one the same.
 */
export const PANDA_ERROR_CODES = [
  'ARCH_MISMATCH',
  'CANCELLED',
  'CHECKSUM_MISMATCH',
  'CONFLICT',
  'GITHUB_ERROR',
  'INVALID_INPUT',
  'INVALID_MANIFEST',
  'NEEDS_FORCE',
  'NOT_INSTALLED',
  'NO_REGISTRY',
  'NO_TOKEN',
  'PACKAGE_NOT_FOUND',
  'REGISTRY_NOT_FOUND',
  'SYSTEM_ERROR',
  'UNSUPPORTED_PLATFORM',
  'VERSION_NOT_FOUND',
] as const

/** Machine-readable reasons a Pandabrew operation can fail. Shown as `code` in `--json` output. */
export type PandaErrorCode = (typeof PANDA_ERROR_CODES)[number]

/**
 * An expected failure with a message a user can act on.
 *
 * Every feature module throws this instead of a bare `Error`, so the command layer
 * (`src/commands/runtime.ts`) can turn it into one CLI error with a code and a hint.
 * Anything else that escapes is a bug and is reported as such.
 *
 * @example
 * ```ts
 * throw new PandaError('NO_REGISTRY', 'No Registry is set.', {
 *   hint: 'Run `panda registry set <owner/repo>`.',
 * })
 * ```
 */
export class PandaError extends Error {
  override name = 'PandaError'
  /** Machine-readable reason. */
  readonly code: PandaErrorCode
  /** What the user can do next, when there is something to do. */
  readonly hint: string | undefined

  /**
   * @param code - Machine-readable reason.
   * @param message - One sentence that says what went wrong.
   * @param options - `hint` is the next step for the user; `cause` keeps the underlying error.
   */
  constructor(
    code: PandaErrorCode,
    message: string,
    options: { hint?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.code = code
    this.hint = options.hint
  }
}

/**
 * Reads the message of an unknown thrown value.
 *
 * Used where a system call or `fetch` fails and its text becomes part of a `PandaError`.
 *
 * @param error - Whatever was thrown.
 * @returns The error's message, or its string form.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

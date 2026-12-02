/** A progress bar for one download, upload or archive step. */
export type Progress = {
  /** Reports the number of bytes handled so far. */
  update(doneBytes: number): void
  /** Replaces the bar with a finished line. */
  finish(): void
}

/**
 * What a long-running operation tells the person watching it.
 *
 * Feature code reports through this instead of printing, so the same install runs
 * silently for an agent or `--json` and with progress for a human. `createRuntime`
 * picks the implementation.
 */
export type Reporter = {
  /** The headline of an operation, such as "Installing rnote 1.0.0". */
  step(message: string): void
  /** One finished part of it, such as a path that was put in place. */
  done(message: string): void
  /** Something the user should know that is not a problem. */
  note(message: string): void
  /** Something that needs attention but did not stop the operation. */
  warn(message: string): void
  /** The closing line, such as "rnote 1.0.0 installed". */
  success(message: string): void
  /** Starts a progress bar for a step with a known size. */
  progress(label: string, totalBytes: number): Progress
}

/** A Reporter that says nothing; used for agents, `--json` and tests. */
export const silentReporter: Reporter = {
  step() {},
  done() {},
  note() {},
  warn() {},
  success() {},
  progress: () => ({ update() {}, finish() {} }),
}

/** The part of a terminal stream the human Reporter needs. */
type Output = {
  write(text: string): unknown
  isTTY?: boolean
  columns?: number
}

/**
 * Formats a number of bytes for people.
 *
 * @param bytes - A size in bytes.
 * @returns Such as `512 B`, `3.4 kB` or `106.9 MB` (decimal units, as Finder shows them).
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} kB`
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`
}

/**
 * Creates the Reporter that talks to a person in a terminal.
 *
 * Everything goes to standard error, so standard output stays free for the result of
 * commands such as `panda list`. Colors and the moving progress bar are used only when
 * the stream is a terminal and `NO_COLOR` is not set.
 *
 * @param output - Where to write; standard error by default.
 * @param env - Read for `NO_COLOR`.
 * @returns The Reporter.
 */
export function createHumanReporter(
  output: Output = process.stderr,
  env: Record<string, string | undefined> = process.env,
): Reporter {
  const live = output.isTTY === true
  const colors = live && !env.NO_COLOR
  const paint = (code: number, text: string): string =>
    colors ? `\u001B[${code}m${text}\u001B[0m` : text
  const line = (text: string): void => void output.write(`${text}\n`)

  return {
    step: (message) => line(`🐼 ${paint(1, message)}`),
    done: (message) => line(`   ${paint(32, '✓')} ${message}`),
    note: (message) => line(`   ${paint(2, `· ${message}`)}`),
    warn: (message) => line(`   ${paint(33, '!')} ${message}`),
    success: (message) => line(`🎋 ${paint(1, message)}`),
    progress(label, totalBytes) {
      let shown = -1
      return {
        update(doneBytes) {
          // Without a terminal there is nothing to redraw: only the finished line is printed.
          if (!live) return
          const ratio = totalBytes > 0 ? Math.min(doneBytes / totalBytes, 1) : 0
          const percent = Math.floor(ratio * 100)
          // Redraw once per percent, not once per chunk.
          if (percent === shown) return
          shown = percent
          const width = 20
          const filled = Math.round(ratio * width)
          const bar = `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`
          output.write(
            `\r   ${paint(36, bar)} ${String(percent).padStart(3)}% ${label} ${paint(2, formatBytes(totalBytes))}`,
          )
        },
        finish() {
          // Clear the bar before the finished line takes its place.
          if (live) output.write('\r\u001B[2K')
          line(`   ${paint(32, '✓')} ${label} ${paint(2, formatBytes(totalBytes))}`)
        },
      }
    },
  }
}

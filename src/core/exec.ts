import { spawn } from 'node:child_process'

import { errorMessage } from './errors.ts'

/** What a finished system command left behind. */
export type ExecResult = {
  /** Exit code; `-1` when the command was killed by a signal or the timeout. */
  code: number
  stdout: string
  stderr: string
}

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

function killProcessGroup(
  child: ReturnType<typeof spawn>,
  useProcessGroup: boolean,
  signal: NodeJS.Signals,
): void {
  if (useProcessGroup && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // Fall back to signaling the direct child if the group is already gone.
    }
  }
  child.kill(signal)
}

/**
 * Runs a macOS system tool (`plutil`, `ps`, `osascript`, `xattr`, `gh`) and collects its output.
 *
 * Arguments are passed as an array, never through a shell, so a path with spaces or
 * quotes cannot change the command. A missing tool resolves with code `127` instead of
 * throwing, because callers such as the token lookup treat "not installed" as a normal answer.
 *
 * @param command - Absolute path or name of the executable.
 * @param args - Arguments, one per element.
 * @param options - `timeoutMs` kills the command after that long; `input` is written to its stdin.
 * @returns Exit code and captured output.
 *
 * @example
 * ```ts
 * const { stdout } = await exec('/usr/bin/plutil', ['-extract', 'CFBundleName', 'raw', '-o', '-', plist])
 * ```
 */
export function exec(
  command: string,
  args: string[],
  options: { timeoutMs?: number; input?: string; cwd?: string } = {},
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const useProcessGroup = options.timeoutMs !== undefined
    const child = spawn(command, args, {
      cwd: options.cwd,
      detached: useProcessGroup,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const signalHandlers: [NodeJS.Signals, () => void][] = []
    const cleanupSignals = (): void => {
      for (const [signal, handler] of signalHandlers) {
        process.off(signal, handler)
      }
      signalHandlers.length = 0
    }
    const finish = (result: ExecResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanupSignals()
      resolve(result)
    }

    // Forward termination signals to detached child groups so Ctrl-C never orphans mutators.
    if (useProcessGroup) {
      for (const signal of FORWARDED_SIGNALS) {
        const handler = (): void => {
          killProcessGroup(child, true, signal)
          cleanupSignals()
          process.kill(process.pid, signal)
        }
        signalHandlers.push([signal, handler])
        process.on(signal, handler)
      }
    }

    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            killProcessGroup(child, useProcessGroup, 'SIGKILL')
            // Destroy pipes so an orphaned descendant cannot keep stdio open past the timeout.
            child.stdout.destroy()
            child.stderr.destroy()
            child.stdin.destroy()
            finish({ code: -1, stdout, stderr })
          }, options.timeoutMs)

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    // The executable does not exist or cannot be started.
    child.on('error', (error) => {
      finish({ code: 127, stdout, stderr: stderr || errorMessage(error) })
    })
    child.on('close', (code) => {
      finish({ code: code ?? -1, stdout, stderr })
    })
    // A tool that exits before reading its input must not crash us with EPIPE.
    child.stdin.on('error', () => {})
    child.stdin.end(options.input)
  })
}

import { spawn } from 'node:child_process'

import { PandaError, errorMessage } from './errors.ts'

/** What a finished system command left behind. */
export type ExecResult = {
  /** Exit code; `-1` when the command was killed by a signal or the timeout. */
  code: number
  stdout: string
  stderr: string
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
  options: { timeoutMs?: number; input?: string } = {},
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => child.kill('SIGKILL'), options.timeoutMs)

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    // The executable does not exist or cannot be started.
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ code: 127, stdout, stderr: stderr || errorMessage(error) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, stdout, stderr })
    })
    // A tool that exits before reading its input must not crash us with EPIPE.
    child.stdin.on('error', () => {})
    child.stdin.end(options.input)
  })
}

/**
 * Runs a system tool that has to succeed, and turns a failure into a `PandaError`.
 *
 * @param command - Absolute path or name of the executable.
 * @param args - Arguments, one per element.
 * @param options - Same as {@link exec}.
 * @returns The command's standard output.
 * @throws PandaError `SYSTEM_ERROR` when the exit code is not zero.
 */
export async function execOrThrow(
  command: string,
  args: string[],
  options: { timeoutMs?: number; input?: string } = {},
): Promise<string> {
  const result = await exec(command, args, options)
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.code}`
    throw new PandaError('SYSTEM_ERROR', `${command} failed: ${detail}`)
  }
  return result.stdout
}

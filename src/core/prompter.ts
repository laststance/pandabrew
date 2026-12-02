import { confirm, isCancel } from '@clack/prompts'

import { PandaError } from './errors.ts'

/**
 * Asks the person at the terminal a yes/no question.
 *
 * Feature code gets one only when someone is there to answer; otherwise it gets
 * `undefined` and has to be told `--force` (see `requireConsent`).
 */
export type Prompter = {
  /**
   * @param message - The question.
   * @returns `true` for yes, `false` for no.
   * @throws PandaError `CANCELLED` when the user presses Ctrl-C.
   */
  confirm(message: string): Promise<boolean>
}

/**
 * Creates the Prompter that asks on the terminal. The default answer is "no".
 *
 * @returns The Prompter.
 */
export function createTerminalPrompter(): Prompter {
  return {
    async confirm(message) {
      const answer = await confirm({ message, initialValue: false, output: process.stderr })
      if (isCancel(answer)) throw new PandaError('CANCELLED', 'Cancelled.')
      return answer
    },
  }
}

/**
 * Gets the user's agreement before something of theirs is replaced or quit.
 *
 * Used by install, upgrade and uninstall before they touch a file Pandabrew did not
 * put there or a running App. `--force` answers yes; without a terminal and without
 * `--force` the operation stops instead of guessing.
 *
 * @param prompter - The Prompter, or `undefined` when nobody can answer.
 * @param force - Whether `--force` was given.
 * @param ask - `question` is asked on a terminal; `refusal` is the error message without one,
 *   and `hint` replaces the general advice to pass `--force` where a safer way exists.
 * @throws PandaError `NEEDS_FORCE` when nobody can answer and `--force` was not given.
 * @throws PandaError `CANCELLED` when the user says no.
 */
export async function requireConsent(
  prompter: Prompter | undefined,
  force: boolean,
  ask: { question: string; refusal: string; hint?: string },
): Promise<void> {
  if (force) return
  if (prompter === undefined) {
    throw new PandaError('NEEDS_FORCE', ask.refusal, {
      hint: ask.hint ?? 'Run the command again with --force to go ahead.',
    })
  }
  if (!(await prompter.confirm(ask.question)))
    throw new PandaError('CANCELLED', 'Cancelled: nothing was changed.')
}

import { PandaError } from '../../core/errors.ts'

/** A GitHub owner or repository name. */
const PART = '[A-Za-z0-9][A-Za-z0-9._-]*'
const SHORT_FORM = new RegExp(`^(${PART})/(${PART})$`)
const URL_FORM = new RegExp(
  `^(?:https://github\\.com/|git@github\\.com:)(${PART})/(${PART}?)(?:\\.git)?/?$`,
)

/**
 * Reads the repository a user names as their Registry.
 *
 * Accepts what people paste: `owner/repo`, the `https://github.com/...` address, or
 * the SSH clone address. Called by `panda registry set` and `panda registry init`.
 *
 * @param input - What the user typed.
 * @returns The owner and the repository name.
 * @throws PandaError `INVALID_INPUT` when it is none of the three forms.
 *
 * @example
 * ```ts
 * parseRepoName('https://github.com/laststance/pandabrew-registry.git')
 * // { owner: 'laststance', name: 'pandabrew-registry' }
 * ```
 */
export function parseRepoName(input: string): { owner: string; name: string } {
  const match = SHORT_FORM.exec(input.trim()) ?? URL_FORM.exec(input.trim())
  const owner = match?.[1]
  const name = match?.[2]
  if (owner === undefined || name === undefined) {
    throw new PandaError('INVALID_INPUT', `"${input}" is not a GitHub repository.`, {
      hint: 'Write it as owner/repo, for example "laststance/pandabrew-registry".',
    })
  }
  return { owner, name }
}

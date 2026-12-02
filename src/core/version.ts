import manifest from '../../package.json' with { type: 'json' }

/** The version of Pandabrew itself, taken from `package.json` when the CLI is bundled. */
export const VERSION: string = manifest.version

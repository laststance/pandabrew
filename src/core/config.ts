import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { z } from 'zod'

import { PandaError } from './errors.ts'
import type { PandaPaths } from './paths.ts'

const ConfigSchema = z.object({
  /** `owner/name` of the registered Registry. */
  registry: z.string().optional(),
})

/** Pandabrew's settings on this Mac (`~/.config/.pandabrew/config.json`). */
type Config = z.infer<typeof ConfigSchema>

/**
 * Reads Pandabrew's settings.
 *
 * @param paths - Where Pandabrew keeps its files.
 * @returns The settings; empty when the file is missing or unreadable.
 */
export async function readConfig(paths: PandaPaths): Promise<Config> {
  const text = await readFile(paths.configFile, 'utf8').catch(() => undefined)
  if (text === undefined) return {}
  try {
    const parsed = ConfigSchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : {}
  } catch {
    return {}
  }
}

/**
 * Saves Pandabrew's settings.
 *
 * The file is written beside its final place and renamed, so a crash cannot leave half a file.
 *
 * @param paths - Where Pandabrew keeps its files.
 * @param config - The settings to save.
 */
export async function writeConfig(paths: PandaPaths, config: Config): Promise<void> {
  await writeJsonFile(paths.configFile, config)
}

/**
 * Returns the registered Registry or explains how to register one.
 *
 * Every command that needs the Registry calls this first.
 *
 * @param config - The settings.
 * @returns `owner/name` of the Registry.
 * @throws PandaError `NO_REGISTRY` when none is registered.
 */
export function requireRegistry(config: Config): string {
  if (config.registry === undefined) {
    throw new PandaError('NO_REGISTRY', 'No Registry is registered on this Mac.', {
      hint: 'Run `panda registry set <owner/repo>`, or `panda registry init <owner/repo>` to create one.',
    })
  }
  return config.registry
}

/**
 * Writes a JSON file atomically, creating its folder when needed.
 *
 * Shared by the settings and the Receipts.
 *
 * @param file - Path of the file.
 * @param value - The value to store.
 */
export async function writeJsonFile(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`)
  await rename(temporary, file)
}

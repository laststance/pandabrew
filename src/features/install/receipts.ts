import { readFile, readdir, rm } from 'node:fs/promises'
import path from 'node:path'

import { z } from 'zod'

import { writeJsonFile } from '../../core/config.ts'
import { ARCHS } from '../registry/manifest.ts'

const ReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  name: z.string(),
  version: z.string(),
  revision: z.number().int().min(0),
  arch: z.enum(ARCHS),
  /** Content digest of the installed Artifact. */
  digest: z.string(),
  /** `owner/name` of the Registry the Artifact came from. */
  registry: z.string(),
  /** ISO 8601 time of the Install. */
  installedAt: z.string(),
  /** Where each App was placed. */
  apps: z.array(z.object({ name: z.string(), path: z.string() })),
  /** For each Bin: the link on `PATH` and the executable it points to. */
  bins: z.array(z.object({ name: z.string(), path: z.string(), target: z.string() })),
})

/** The record that Pandabrew put one Artifact of a Package on this Mac. */
export type Receipt = z.infer<typeof ReceiptSchema>

/**
 * The Receipts of this Mac, one JSON file per installed Package.
 *
 * Install, upgrade, uninstall and `panda list` all read and write Receipts through
 * this class; nothing else decides what counts as managed.
 *
 * @example
 * ```ts
 * const receipts = new ReceiptStore(paths.receiptsDir)
 * const receipt = await receipts.read('rnote')
 * ```
 */
export class ReceiptStore {
  readonly #dir: string

  /**
   * @param dir - Folder that holds the Receipt files.
   */
  constructor(dir: string) {
    this.#dir = dir
  }

  /**
   * Reads the Receipt of a Package.
   *
   * @param name - Package name.
   * @returns The Receipt, or `undefined` when the Package is not installed. A damaged file counts as missing,
   * so the next Install asks before it replaces anything.
   */
  async read(name: string): Promise<Receipt | undefined> {
    const text = await readFile(this.#file(name), 'utf8').catch(() => undefined)
    if (text === undefined) return undefined
    try {
      const parsed = ReceiptSchema.safeParse(JSON.parse(text))
      return parsed.success ? parsed.data : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Reads every Receipt.
   *
   * @returns The Receipts sorted by Package name.
   */
  async list(): Promise<Receipt[]> {
    const files = await readdir(this.#dir).catch(() => [])
    const names = files
      .filter((file) => file.endsWith('.json'))
      .map((file) => file.slice(0, -'.json'.length))
    const receipts = await Promise.all(names.sort().map((name) => this.read(name)))
    return receipts.filter((receipt) => receipt !== undefined)
  }

  /**
   * Stores the Receipt of a Package, replacing an earlier one.
   *
   * @param receipt - The Receipt.
   */
  async write(receipt: Receipt): Promise<void> {
    await writeJsonFile(this.#file(receipt.name), receipt)
  }

  /**
   * Deletes the Receipt of a Package; a missing one is not an error.
   *
   * @param name - Package name.
   */
  async remove(name: string): Promise<void> {
    await rm(this.#file(name), { force: true })
  }

  #file(name: string): string {
    return path.join(this.#dir, `${name}.json`)
  }
}

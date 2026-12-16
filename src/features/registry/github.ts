import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

import { z } from 'zod'

import { PandaError, errorMessage } from '../../core/errors.ts'

const DEFAULT_API_URL = 'https://api.github.com'
const DEFAULT_UPLOADS_URL = 'https://uploads.github.com'
/** The REST API version every request asks for, so a later default cannot change the answers. */
const API_VERSION = '2022-11-28'
/** Requests that carry no file content give up after this long. */
const REQUEST_TIMEOUT_MS = 30_000
/** Transfers of file content give up after this long without any bytes moving. */
const DEFAULT_IDLE_TIMEOUT_MS = 60_000
/** Maximum delay Node.js `setTimeout` accepts without overflowing to 1ms. */
const MAX_IDLE_TIMEOUT_MS = 2_147_483_647
/** Bounds read-ahead on upload streams so stalls stop progress reporting promptly. */
const UPLOAD_CHUNK_BYTES = 16 * 1024
/** Errors produced from definitive HTTP 4xx refusals (never timeouts or 5xx). */
const definitiveRefusals = new WeakSet<PandaError>()

/** Marks a `PandaError` as a definitive HTTP 4xx rejection so callers know GitHub did not apply a write. */
function markDefinitive(error: PandaError): PandaError {
  definitiveRefusals.add(error)
  return error
}

/** True when GitHub explicitly rejected the request with HTTP 4xx (not a timeout, network drop, or 5xx). */
export function isDefinitiveRefusal(error: unknown): boolean {
  return error instanceof PandaError && definitiveRefusals.has(error)
}

const RepoSchema = z.object({
  full_name: z.string(),
  private: z.boolean(),
  default_branch: z.string(),
  permissions: z.object({ push: z.boolean() }).optional(),
})
const FileSchema = z.object({
  type: z.literal('file'),
  sha: z.string(),
  content: z.string(),
  encoding: z.string(),
})
const DirSchema = z.array(z.object({ name: z.string(), type: z.string(), sha: z.string() }))
const AssetSchema = z.object({ id: z.number(), name: z.string(), size: z.number() })
const ReleaseSchema = z.object({
  id: z.number(),
  tag_name: z.string(),
  name: z.string().nullish(),
  assets: z.array(AssetSchema).default([]),
})

/** How to reach GitHub. Only `token` is needed outside of tests and GitHub Enterprise. */
export type GitHubOptions = {
  token: string
  /** Base URL of the REST API. */
  apiUrl?: string | undefined
  /** Base URL release assets are uploaded to. */
  uploadsUrl?: string | undefined
  /** Sent as `User-Agent`; GitHub rejects requests without one. */
  userAgent?: string
  /** Milliseconds an upload or download may sit idle with no bytes moving before aborting. */
  idleTimeoutMs?: number | undefined
}

/** What Pandabrew needs to know about a repository. */
export type RepoInfo = {
  /** `owner/name`. */
  fullName: string
  private: boolean
  /** Whether the token may write, which `panda publish` needs. */
  canPush: boolean
  defaultBranch: string
}

/** A text file of a repository, with the blob SHA an update has to name. */
export type RepoFile = {
  text: string
  sha: string
}

/** An uploaded release asset. */
export type UploadedAsset = {
  id: number
  name: string
  size: number
}

/** A GitHub Release, reduced to what Pandabrew uses. */
export type Release = {
  id: number
  tag: string
  /** The title of the Release; empty when it has none. */
  name: string
  assets: UploadedAsset[]
}

/** Anything `fetch` accepts as a request body. */
type RequestBody = NonNullable<RequestInit['body']>

/** Options of one HTTP request. */
type SendOptions = {
  headers?: Record<string, string>
  /** Sent as JSON. */
  json?: unknown
  /** A raw body, used for uploads. */
  body?: RequestBody
  /** Status codes the caller handles itself instead of getting an error. */
  allow?: number[]
  /** `false` for transfers of file content, which may take long. */
  timeout?: boolean
  /** Custom abort signal (for example an idle watchdog); replaces the default request timeout. */
  signal?: AbortSignal
  redirect?: 'follow' | 'manual'
}

/**
 * The few GitHub REST API calls Pandabrew needs, with errors turned into `PandaError`s.
 *
 * `Registry` is its only caller in the product; the tests point it at a local fake server.
 * It never clones a repository: files go through the contents API and Artifacts through
 * the Releases API (see `docs/adr/0003`).
 *
 * @example
 * ```ts
 * const github = new GitHubClient({ token })
 * const repo = await github.getRepo('laststance/pandabrew-registry')
 * ```
 */
export class GitHubClient {
  readonly #token: string
  readonly #apiUrl: string
  readonly #uploadsUrl: string
  readonly #userAgent: string
  readonly #idleTimeoutMs: number

  /**
   * @param options - The token, and optionally other base URLs or transfer timeouts.
   */
  constructor(options: GitHubOptions) {
    this.#token = options.token
    this.#apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '')
    this.#uploadsUrl = (options.uploadsUrl ?? DEFAULT_UPLOADS_URL).replace(/\/+$/, '')
    this.#userAgent = options.userAgent ?? 'pandabrew'
    this.#idleTimeoutMs = clampIdleTimeout(options.idleTimeoutMs)
  }

  /**
   * Asks GitHub who the token belongs to.
   *
   * @returns The account's login name.
   * @throws PandaError `NO_TOKEN` when GitHub rejects the token.
   */
  async getUser(): Promise<{ login: string }> {
    const response = await this.#send('GET', `${this.#apiUrl}/user`)
    return z.object({ login: z.string() }).parse(await response.json())
  }

  /**
   * Looks up a repository.
   *
   * @param repo - `owner/name`.
   * @returns The repository, or `undefined` when it does not exist or the token cannot see it.
   */
  async getRepo(repo: string): Promise<RepoInfo | undefined> {
    const response = await this.#send('GET', `${this.#apiUrl}/repos/${repo}`, { allow: [404] })
    if (response.status === 404) return undefined
    return toRepoInfo(RepoSchema.parse(await response.json()))
  }

  /**
   * Creates a private repository with a first commit.
   *
   * The first commit matters: GitHub cannot create a Release in an empty repository.
   *
   * @param owner - The user or organization that will own it.
   * @param name - Repository name.
   * @param description - Shown on the repository page.
   * @returns The new repository.
   * @throws PandaError `CONFLICT` when the name is taken.
   */
  async createRepo(owner: string, name: string, description: string): Promise<RepoInfo> {
    const { login } = await this.getUser()
    // A user's own repositories and an organization's are created through different endpoints.
    const url =
      login.toLowerCase() === owner.toLowerCase()
        ? `${this.#apiUrl}/user/repos`
        : `${this.#apiUrl}/orgs/${owner}/repos`
    const response = await this.#send('POST', url, {
      json: { name, description, private: true, auto_init: true },
      allow: [422],
    })
    if (response.status === 422) {
      throw new PandaError(
        'CONFLICT',
        `${owner}/${name} cannot be created: ${await readMessage(response)}`,
        {
          hint: `If it already exists, register it with \`panda registry set ${owner}/${name}\`.`,
        },
      )
    }
    return toRepoInfo(RepoSchema.parse(await response.json()))
  }

  /**
   * Reads a text file from the default branch.
   *
   * @param repo - `owner/name`.
   * @param filePath - Path inside the repository.
   * @returns The file's text and blob SHA, or `undefined` when there is no such file.
   */
  async getFile(repo: string, filePath: string): Promise<RepoFile | undefined> {
    const url = `${this.#apiUrl}/repos/${repo}/contents/${encodePath(filePath)}`
    const response = await this.#send('GET', url, { allow: [404] })
    if (response.status === 404) return undefined
    const file = FileSchema.parse(await response.json())
    if (file.encoding === 'base64')
      return { text: Buffer.from(file.content, 'base64').toString('utf8'), sha: file.sha }

    // Files over 1 MB come without content: fetch the exact blob by SHA so bytes and SHA stay bound.
    const raw = await this.#send(
      'GET',
      `${this.#apiUrl}/repos/${repo}/git/blobs/${encodeURIComponent(file.sha)}`,
      { headers: { accept: 'application/vnd.github.raw+json' } },
    )
    return { text: await raw.text(), sha: file.sha }
  }

  /**
   * Lists the names of the files in a folder of the default branch.
   *
   * @param repo - `owner/name`.
   * @param dirPath - Path of the folder inside the repository.
   * @returns File names, or `undefined` when there is no such folder.
   */
  async listFiles(repo: string, dirPath: string): Promise<string[] | undefined> {
    const response = await this.#send(
      'GET',
      `${this.#apiUrl}/repos/${repo}/contents/${encodePath(dirPath)}`,
      {
        allow: [404],
      },
    )
    if (response.status === 404) return undefined
    const entries = DirSchema.parse(await response.json())
    return entries.filter((entry) => entry.type === 'file').map((entry) => entry.name)
  }

  /**
   * Creates or replaces a text file with one commit on the default branch.
   *
   * @param repo - `owner/name`.
   * @param filePath - Path inside the repository.
   * @param file - `text` is the new content, `message` the commit message, `sha` the blob SHA of the
   * version being replaced (leave it out to create the file).
   * @throws PandaError `CONFLICT` when the file changed since `sha` was read, or exists although `sha` was left out.
   */
  async putFile(
    repo: string,
    filePath: string,
    file: { text: string; message: string; sha?: string | undefined },
  ): Promise<void> {
    const body: Record<string, string> = {
      message: file.message,
      content: Buffer.from(file.text, 'utf8').toString('base64'),
    }
    if (file.sha !== undefined) body.sha = file.sha
    const response = await this.#send(
      'PUT',
      `${this.#apiUrl}/repos/${repo}/contents/${encodePath(filePath)}`,
      {
        json: body,
        allow: [409, 422],
      },
    )
    if (response.status === 409 || response.status === 422) {
      const message = await readMessage(response)
      // 409: the SHA is stale. 422 naming the SHA: the file exists and none was sent. Anything else is a real refusal.
      if (response.status === 409 || message.includes('sha')) {
        throw new PandaError(
          'CONFLICT',
          `${filePath} changed in ${repo} while it was being updated.`,
        )
      }
      throw markDefinitive(
        new PandaError('GITHUB_ERROR', `GitHub refused to write ${filePath}: ${message}`),
      )
    }
  }

  /**
   * Deletes a text file with one commit on the default branch.
   *
   * Used by `panda unpublish` when removing a Package or its last remaining Artifact.
   *
   * @param repo - `owner/name`.
   * @param filePath - Path inside the repository.
   * @param file - `message` is the commit message and `sha` the blob SHA being deleted.
   * @returns `true` when deleted, `false` when the file was already absent.
   * @throws PandaError `CONFLICT` when the file changed since `sha` was read.
   */
  async deleteFile(
    repo: string,
    filePath: string,
    file: { message: string; sha: string },
  ): Promise<boolean> {
    const response = await this.#send(
      'DELETE',
      `${this.#apiUrl}/repos/${repo}/contents/${encodePath(filePath)}`,
      {
        json: { message: file.message, sha: file.sha },
        allow: [404, 409],
      },
    )
    if (response.status === 404) return false
    if (response.status === 409) {
      throw new PandaError('CONFLICT', `${filePath} changed in ${repo} while it was being deleted.`)
    }
    return true
  }

  /**
   * Finds the published Release of a tag.
   *
   * @returns The Release, or `undefined` when the tag has none.
   */
  async getReleaseByTag(repo: string, tag: string): Promise<Release | undefined> {
    const response = await this.#send(
      'GET',
      `${this.#apiUrl}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`,
      {
        allow: [404],
      },
    )
    if (response.status === 404) return undefined
    return toRelease(ReleaseSchema.parse(await response.json()))
  }

  /**
   * Creates a Release and its tag on the default branch.
   *
   * @param release - `tag` is the new git tag, `name` the title and `body` the notes.
   * @returns The new Release.
   * @throws PandaError `CONFLICT` when a Release already exists for `release.tag`.
   */
  async createRelease(
    repo: string,
    release: { tag: string; name: string; body: string },
  ): Promise<Release> {
    const response = await this.#send('POST', `${this.#apiUrl}/repos/${repo}/releases`, {
      json: { tag_name: release.tag, name: release.name, body: release.body },
      allow: [422],
    })
    if (response.status === 422) {
      const detail = await readErrorBody(response)
      // Only a duplicate Release on this tag is a Revision conflict; other 422s (validation, immutable releases) are real errors.
      const duplicateTag =
        detail.errors.some(
          (entry) => entry.field === 'tag_name' && entry.code === 'already_exists',
        ) || detail.message.includes('already_exists')
      if (duplicateTag) {
        throw new PandaError(
          'CONFLICT',
          `A Release already exists for tag ${release.tag} in ${repo}.`,
        )
      }
      throw new PandaError(
        'GITHUB_ERROR',
        `GitHub refused to create Release ${release.tag}: ${detail.message}`,
      )
    }
    return toRelease(ReleaseSchema.parse(await response.json()))
  }

  /**
   * Deletes a Release together with its assets. The git tag stays; see {@link deleteTag}.
   */
  async deleteRelease(repo: string, releaseId: number): Promise<void> {
    await this.#send('DELETE', `${this.#apiUrl}/repos/${repo}/releases/${releaseId}`, {
      allow: [404],
    })
  }

  /**
   * Checks whether a git tag ref already exists in the repository.
   *
   * Used before `createRelease` so upload-failure rollback never deletes a pre-existing bare git tag.
   *
   * @param repo - `owner/name`.
   * @param tag - Tag name.
   * @returns `true` when `refs/tags/<tag>` already exists, `false` on 404.
   */
  async hasTag(repo: string, tag: string): Promise<boolean> {
    const response = await this.#send(
      'GET',
      `${this.#apiUrl}/repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`,
      { allow: [404] },
    )
    await response.body?.cancel().catch(() => {})
    return response.status !== 404
  }

  /**
   * Deletes a git tag; a tag that does not exist is not an error.
   *
   * GitHub answers 422 with "Reference does not exist" for a missing tag; any other 422
   * (such as a protected or immutable tag) is reported as an error instead of swallowed.
   */
  async deleteTag(repo: string, tag: string): Promise<void> {
    const response = await this.#send(
      'DELETE',
      `${this.#apiUrl}/repos/${repo}/git/refs/tags/${encodeURIComponent(tag)}`,
      {
        allow: [404, 422],
      },
    )
    if (response.status === 422) {
      const message = await readMessage(response)
      if (message.includes('Reference does not exist')) return
      throw new PandaError('GITHUB_ERROR', `GitHub refused to delete tag ${tag}: ${message}`)
    }
  }

  /**
   * Uploads a file as an asset of a Release, streaming it from disk with an idle timeout.
   *
   * @param repo - `owner/name`.
   * @param releaseId - The Release to attach the asset to.
   * @param asset - `name` is the asset's file name, `file` its path on disk and `size` its size in bytes.
   * @param onProgress - Called with the number of bytes sent so far.
   * @returns The stored asset.
   * @throws PandaError `GITHUB_ERROR` when the upload stalls, fails, or is refused.
   */
  async uploadAsset(
    repo: string,
    releaseId: number,
    asset: { name: string; file: string; size: number },
    onProgress?: (sentBytes: number) => void,
  ): Promise<UploadedAsset> {
    const guard = createIdleGuard(this.#idleTimeoutMs, 'upload')
    let sent = 0
    const readStream = createReadStream(asset.file, { highWaterMark: UPLOAD_CHUNK_BYTES })
    const meter = new Transform({
      highWaterMark: UPLOAD_CHUNK_BYTES,
      transform(chunk: Buffer, _encoding, done) {
        guard.touch()
        sent += chunk.length
        onProgress?.(sent)
        done(null, chunk)
      },
    })
    // pipeline closes the file when the request ends or aborts early, and propagates read failures.
    const piped = pipeline(readStream, meter, { signal: guard.signal }).catch(() => {})

    const url = `${this.#uploadsUrl}/repos/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(asset.name)}`
    try {
      const response = await this.#send('POST', url, {
        // GitHub wants the length up front; with it the body is not sent in chunked encoding.
        headers: { 'content-type': 'application/zstd', 'content-length': String(asset.size) },
        body: Readable.toWeb(meter, {
          strategy: { highWaterMark: 1 },
        }) as unknown as RequestBody,
        signal: guard.signal,
      })
      guard.touch()
      const text = await readResponseTextWithIdle(response, guard)
      return parseUploadedAsset(text)
    } catch (error) {
      if (guard.timedOut()) throw guard.error()
      throw error
    } finally {
      guard.dispose()
      readStream.destroy()
      meter.destroy()
      await piped
    }
  }

  /**
   * Downloads a release asset to a file and reports its checksum, aborting if no bytes arrive.
   *
   * GitHub answers with a redirect to a signed storage URL (or occasionally streams a direct 200).
   * The redirected request must not carry the token (the storage service rejects two credentials),
   * so the redirect is followed by hand. Both direct 200 and redirected responses share the idle
   * watchdog so healthy slow transfers finish while stalled connections fail cleanly.
   *
   * @param repo - `owner/name`.
   * @param assetId - The asset's id, as recorded in the Manifest.
   * @param destination - Path of the file to write.
   * @param onProgress - Called with the bytes received so far and the total when the server gave one.
   * @returns Size and lower-case hex SHA-256 of what was written, or `undefined` when there is no asset with that id.
   * @throws PandaError `GITHUB_ERROR` when the download stalls or fails.
   */
  async downloadAsset(
    repo: string,
    assetId: number,
    destination: string,
    onProgress?: (receivedBytes: number, totalBytes: number | undefined) => void,
  ): Promise<{ size: number; sha256: string } | undefined> {
    let guard = createIdleGuard(this.#idleTimeoutMs, 'download')
    let tempPath: string | undefined
    try {
      const opened = await this.#openAssetStream(repo, assetId, guard)
      if (opened === undefined) return undefined
      guard = opened.guard
      const { response } = opened
      if (response.body === null)
        throw new PandaError('GITHUB_ERROR', 'The download has no content.')

      const total = Number(response.headers.get('content-length')) || undefined
      const hash = createHash('sha256')
      let size = 0
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          guard.touch()
          hash.update(chunk)
          size += chunk.length
          onProgress?.(size, total)
          done(null, chunk)
        },
      })
      // Write to an exclusive sibling temp file so a failed open or stalled transfer never deletes an existing file.
      tempPath = `${destination}.part-${randomBytes(6).toString('hex')}`
      await pipeline(
        Readable.fromWeb(response.body as unknown as NodeReadableStream),
        meter,
        createWriteStream(tempPath, { flags: 'wx' }),
        { signal: guard.signal },
      )
      await rename(tempPath, destination)
      tempPath = undefined
      return { size, sha256: hash.digest('hex') }
    } catch (error) {
      if (tempPath !== undefined) await rm(tempPath, { force: true }).catch(() => {})
      if (guard.timedOut()) throw guard.error()
      if (error instanceof PandaError) throw error
      throw new PandaError('GITHUB_ERROR', `The download was interrupted: ${errorMessage(error)}`, {
        cause: error,
      })
    } finally {
      guard.dispose()
    }
  }

  /** Requests a release asset and manually follows a 3xx redirect without forwarding the token. */
  async #openAssetStream(
    repo: string,
    assetId: number,
    initialGuard: IdleGuard,
  ): Promise<{ response: Response; guard: IdleGuard } | undefined> {
    const assetUrl = `${this.#apiUrl}/repos/${repo}/releases/assets/${assetId}`
    const initial = await this.#send('GET', assetUrl, {
      headers: { accept: 'application/octet-stream' },
      redirect: 'manual',
      signal: initialGuard.signal,
      allow: [404],
    })
    if (initial.status === 404) {
      await initial.body?.cancel().catch(() => {})
      return undefined
    }
    if (initial.status < 300 || initial.status >= 400) {
      initialGuard.touch()
      return { response: initial, guard: initialGuard }
    }

    const location = initial.headers.get('location')
    // Disarm the API-hop guard before cancelling the redirect body so it cannot mask storage errors.
    initialGuard.dispose()
    await initial.body?.cancel().catch(() => {})
    if (location === null)
      throw new PandaError('GITHUB_ERROR', 'GitHub sent a redirect without a location.')
    const storageUrl = new URL(location, assetUrl).toString()
    const storageGuard = createIdleGuard(this.#idleTimeoutMs, 'download')
    try {
      const redirected = await fetch(storageUrl, {
        headers: { 'user-agent': this.#userAgent },
        signal: storageGuard.signal,
      }).catch((error: unknown) => {
        if (storageGuard.timedOut()) throw storageGuard.error()
        throw unreachable(error)
      })
      if (!redirected.ok) {
        await redirected.body?.cancel().catch(() => {})
        throw new PandaError(
          'GITHUB_ERROR',
          `The download failed with status ${redirected.status}.`,
        )
      }
      storageGuard.touch()
      return { response: redirected, guard: storageGuard }
    } catch (error) {
      storageGuard.dispose()
      throw error
    }
  }

  /** Sends one request with the token and turns every unexpected status into a `PandaError`. */
  async #send(method: string, url: string, options: SendOptions = {}): Promise<Response> {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${this.#token}`,
      'user-agent': this.#userAgent,
      'x-github-api-version': API_VERSION,
      ...options.headers,
    }
    const init: RequestInit & { duplex?: 'half' } = {
      method,
      headers,
      redirect: options.redirect ?? 'follow',
    }
    if (options.json !== undefined) {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(options.json)
    } else if (options.body !== undefined) {
      init.body = options.body
      // Required by fetch for a body that is a stream.
      init.duplex = 'half'
    }
    if (options.signal !== undefined) init.signal = options.signal
    else if (options.timeout !== false) init.signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)

    const response = await fetch(url, init).catch((error: unknown) => {
      throw unreachable(error)
    })
    const redirected =
      options.redirect === 'manual' && response.status >= 300 && response.status < 400
    if (response.ok || redirected || options.allow?.includes(response.status)) return response
    throw await toError(method, url, response)
  }
}

/** Percent-encodes each segment of a repository path, keeping the slashes. */
function encodePath(filePath: string): string {
  return filePath.split('/').map(encodeURIComponent).join('/')
}

function toRelease(release: z.infer<typeof ReleaseSchema>): Release {
  return {
    id: release.id,
    tag: release.tag_name,
    name: release.name ?? '',
    assets: release.assets,
  }
}

function toRepoInfo(repo: z.infer<typeof RepoSchema>): RepoInfo {
  return {
    fullName: repo.full_name,
    private: repo.private,
    canPush: repo.permissions?.push ?? false,
    defaultBranch: repo.default_branch,
  }
}

/** The error for a request that never got an answer. */
function unreachable(error: unknown): PandaError {
  const cause =
    error instanceof Error && error.cause !== undefined
      ? errorMessage(error.cause)
      : errorMessage(error)
  return new PandaError('GITHUB_ERROR', `Could not reach GitHub: ${cause}`, {
    hint: 'Check the network connection and try again.',
    cause: error,
  })
}

/** A watchdog that aborts a streaming transfer after `timeoutMs` without progress. */
type IdleGuard = {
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
 *
 * @param timeoutMs - Maximum silent gap between chunks or response arrival.
 * @param operation - Shown in the timeout message.
 * @returns The watchdog controls; callers must call `dispose()` in a `finally` block.
 */
function createIdleGuard(timeoutMs: number, operation: 'upload' | 'download'): IdleGuard {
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

/** Clamps an optional idle timeout into Node.js's safe positive 32-bit timer range. */
function clampIdleTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_IDLE_TIMEOUT_MS
  }
  return Math.min(Math.trunc(timeoutMs), MAX_IDLE_TIMEOUT_MS)
}

/** Reads a response body as UTF-8 while resetting the idle watchdog on each arriving chunk. */
async function readResponseTextWithIdle(response: Response, guard: IdleGuard): Promise<string> {
  if (response.body === null) return ''
  const chunks: Uint8Array[] = []
  try {
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      guard.touch()
      chunks.push(chunk)
    }
  } catch (error) {
    if (guard.timedOut()) throw guard.error()
    throw unreachable(error)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Parses and validates the JSON body returned by GitHub's asset upload endpoint. */
function parseUploadedAsset(text: string): UploadedAsset {
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(text)
  } catch (error) {
    throw new PandaError('GITHUB_ERROR', 'GitHub returned an invalid upload answer.', {
      cause: error,
    })
  }
  const parsed = AssetSchema.safeParse(parsedJson)
  if (!parsed.success) {
    throw new PandaError('GITHUB_ERROR', 'GitHub returned an invalid upload answer.', {
      cause: parsed.error,
    })
  }
  return parsed.data
}

const GitHubErrorItemSchema = z.object({
  resource: z.string().nullish(),
  field: z.string().nullish(),
  code: z.string().nullish(),
})

const GitHubErrorBodySchema = z.object({
  message: z.string(),
  errors: z.array(z.union([z.string(), GitHubErrorItemSchema])).optional(),
})

/** Reads the `message` and structured `errors` GitHub puts into its error answers. */
async function readErrorBody(
  response: Response,
): Promise<{ message: string; errors: { resource?: string; field?: string; code?: string }[] }> {
  const text = await response.text().catch(() => '')
  try {
    const parsed = GitHubErrorBodySchema.safeParse(JSON.parse(text))
    if (parsed.success) {
      const structured = (parsed.data.errors ?? [])
        .filter(
          (entry): entry is z.infer<typeof GitHubErrorItemSchema> => typeof entry !== 'string',
        )
        .map((entry) => ({
          resource: entry.resource ?? undefined,
          field: entry.field ?? undefined,
          code: entry.code ?? undefined,
        }))
      return { message: parsed.data.message, errors: structured }
    }
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return { message: text.slice(0, 200) || response.statusText, errors: [] }
}

/** Reads the `message` GitHub puts into its error answers. */
async function readMessage(response: Response): Promise<string> {
  return (await readErrorBody(response)).message
}

/** Builds the error for an answer the caller did not expect. */
async function toError(method: string, url: string, response: Response): Promise<PandaError> {
  const message = await readMessage(response)
  if (response.status === 401) {
    return markDefinitive(
      new PandaError('NO_TOKEN', 'GitHub rejected the token.', {
        hint: 'Run `gh auth login`, or set PANDABREW_GITHUB_TOKEN to a token that can read the Registry.',
      }),
    )
  }
  if (
    response.status === 429 ||
    (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')
  ) {
    return markDefinitive(
      new PandaError('GITHUB_ERROR', "GitHub's rate limit is used up.", {
        hint: 'Wait a few minutes and try again.',
      }),
    )
  }
  if (response.status === 403) {
    return markDefinitive(
      new PandaError('GITHUB_ERROR', `GitHub refused the request: ${message}`, {
        hint: 'The token may lack the "repo" scope, or write access to the Registry.',
      }),
    )
  }
  const error = new PandaError(
    'GITHUB_ERROR',
    `GitHub answered ${response.status} to ${method} ${new URL(url).pathname}: ${message}`,
  )
  return response.status >= 400 && response.status < 500 ? markDefinitive(error) : error
}

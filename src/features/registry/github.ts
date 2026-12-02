import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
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

  /**
   * @param options - The token, and optionally other base URLs.
   */
  constructor(options: GitHubOptions) {
    this.#token = options.token
    this.#apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '')
    this.#uploadsUrl = (options.uploadsUrl ?? DEFAULT_UPLOADS_URL).replace(/\/+$/, '')
    this.#userAgent = options.userAgent ?? 'pandabrew'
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

    // Files over 1 MB come without content: ask for the raw bytes.
    const raw = await this.#send('GET', url, {
      headers: { accept: 'application/vnd.github.raw+json' },
    })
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
      throw new PandaError('GITHUB_ERROR', `GitHub refused to write ${filePath}: ${message}`)
    }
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
   */
  async createRelease(
    repo: string,
    release: { tag: string; name: string; body: string },
  ): Promise<Release> {
    const response = await this.#send('POST', `${this.#apiUrl}/repos/${repo}/releases`, {
      json: { tag_name: release.tag, name: release.name, body: release.body },
    })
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
   * Deletes a git tag; a tag that does not exist is not an error.
   */
  async deleteTag(repo: string, tag: string): Promise<void> {
    await this.#send(
      'DELETE',
      `${this.#apiUrl}/repos/${repo}/git/refs/tags/${encodeURIComponent(tag)}`,
      {
        allow: [404, 422],
      },
    )
  }

  /**
   * Uploads a file as an asset of a Release, streaming it from disk.
   *
   * @param repo - `owner/name`.
   * @param releaseId - The Release to attach the asset to.
   * @param asset - `name` is the asset's file name, `file` its path on disk and `size` its size in bytes.
   * @param onProgress - Called with the number of bytes sent so far.
   * @returns The stored asset.
   */
  async uploadAsset(
    repo: string,
    releaseId: number,
    asset: { name: string; file: string; size: number },
    onProgress?: (sentBytes: number) => void,
  ): Promise<UploadedAsset> {
    let sent = 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        sent += chunk.length
        onProgress?.(sent)
        done(null, chunk)
      },
    })
    // pipeline closes the file when the request ends early, and ends the body with an error when the read fails.
    pipeline(createReadStream(asset.file), meter).catch(() => {})

    const url = `${this.#uploadsUrl}/repos/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(asset.name)}`
    const response = await this.#send('POST', url, {
      // GitHub wants the length up front; with it the body is not sent in chunked encoding.
      headers: { 'content-type': 'application/zstd', 'content-length': String(asset.size) },
      body: Readable.toWeb(meter) as unknown as RequestBody,
      timeout: false,
    })
    return AssetSchema.parse(await response.json())
  }

  /**
   * Downloads a release asset to a file and reports its checksum.
   *
   * GitHub answers with a redirect to a signed storage URL. That request must not carry
   * the token (the storage service rejects two credentials), so the redirect is followed by hand.
   *
   * @param repo - `owner/name`.
   * @param assetId - The asset's id, as recorded in the Manifest.
   * @param destination - Path of the file to write.
   * @param onProgress - Called with the bytes received so far and the total when the server gave one.
   * @returns Size and lower-case hex SHA-256 of what was written, or `undefined` when there is no asset with that id.
   * @throws PandaError `GITHUB_ERROR` when the download fails.
   */
  async downloadAsset(
    repo: string,
    assetId: number,
    destination: string,
    onProgress?: (receivedBytes: number, totalBytes: number | undefined) => void,
  ): Promise<{ size: number; sha256: string } | undefined> {
    let response = await this.#send(
      'GET',
      `${this.#apiUrl}/repos/${repo}/releases/assets/${assetId}`,
      {
        headers: { accept: 'application/octet-stream' },
        redirect: 'manual',
        timeout: false,
        allow: [404],
      },
    )
    if (response.status === 404) return undefined
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (location === null)
        throw new PandaError('GITHUB_ERROR', 'GitHub sent a redirect without a location.')
      response = await fetch(location, { headers: { 'user-agent': this.#userAgent } }).catch(
        (error: unknown) => {
          throw unreachable(error)
        },
      )
      if (!response.ok)
        throw new PandaError('GITHUB_ERROR', `The download failed with status ${response.status}.`)
    }
    if (response.body === null) throw new PandaError('GITHUB_ERROR', 'The download has no content.')

    const total = Number(response.headers.get('content-length')) || undefined
    const hash = createHash('sha256')
    let size = 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        hash.update(chunk)
        size += chunk.length
        onProgress?.(size, total)
        done(null, chunk)
      },
    })
    try {
      await pipeline(
        Readable.fromWeb(response.body as unknown as NodeReadableStream),
        meter,
        createWriteStream(destination),
      )
    } catch (error) {
      throw new PandaError('GITHUB_ERROR', `The download was interrupted: ${errorMessage(error)}`, {
        cause: error,
      })
    }
    return { size, sha256: hash.digest('hex') }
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
    if (options.timeout !== false) init.signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)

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

/** Reads the `message` GitHub puts into its error answers. */
async function readMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => '')
  try {
    const parsed = z.object({ message: z.string() }).safeParse(JSON.parse(text))
    if (parsed.success) return parsed.data.message
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return text.slice(0, 200) || response.statusText
}

/** Builds the error for an answer the caller did not expect. */
async function toError(method: string, url: string, response: Response): Promise<PandaError> {
  const message = await readMessage(response)
  if (response.status === 401) {
    return new PandaError('NO_TOKEN', 'GitHub rejected the token.', {
      hint: 'Run `gh auth login`, or set PANDABREW_GITHUB_TOKEN to a token that can read the Registry.',
    })
  }
  if (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0') {
    return new PandaError('GITHUB_ERROR', "GitHub's rate limit is used up.", {
      hint: 'Wait a few minutes and try again.',
    })
  }
  if (response.status === 403) {
    return new PandaError('GITHUB_ERROR', `GitHub refused the request: ${message}`, {
      hint: 'The token may lack the "repo" scope, or write access to the Registry.',
    })
  }
  return new PandaError(
    'GITHUB_ERROR',
    `GitHub answered ${response.status} to ${method} ${new URL(url).pathname}: ${message}`,
  )
}

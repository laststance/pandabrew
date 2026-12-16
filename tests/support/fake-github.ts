import { createHash } from 'node:crypto'
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { onTestFinished } from 'vite-plus/test'

/** A Release of a fake repository. */
export type FakeRelease = {
  id: number
  tag: string
  name: string
  body: string
  assets: { id: number; name: string; content: Buffer }[]
}

/** A repository held in memory by the fake server. */
export type FakeRepo = {
  fullName: string
  private: boolean
  /** Whether the test token may write. */
  push: boolean
  /** File contents by path. */
  files: Map<string, string>
  releases: FakeRelease[]
  /** Git tags. Like GitHub, deleting a Release leaves its tag. */
  tags: Set<string>
  /** Commit messages of file writes, oldest first. */
  commits: string[]
}

/** One request the fake server received. */
export type FakeRequest = {
  method: string
  path: string
  authorization: string | undefined
  contentLength: string | undefined
  transferEncoding: string | undefined
}

/** A running fake of the GitHub REST API. */
export type FakeGitHub = {
  /** Pass as `PANDABREW_GITHUB_API_URL`. */
  apiUrl: string
  /** Pass as `PANDABREW_GITHUB_UPLOADS_URL`. */
  uploadsUrl: string
  /** The only token the server accepts. */
  token: string
  /** Login of the account the token belongs to. */
  login: string
  /** Every request received, oldest first. */
  requests: FakeRequest[]
  /** Puts a repository on the fake GitHub. */
  addRepo(fullName: string, options?: { private?: boolean; push?: boolean }): FakeRepo
  /** Returns a repository; throws when it does not exist. */
  repo(fullName: string): FakeRepo
  hasRepo(fullName: string): boolean
  /**
   * Runs an effect just before the next matching request is handled: what another client
   * that changes the repository in between looks like.
   */
  beforeNext(match: { method: string; path: RegExp }, effect: () => void | Promise<void>): void
  /** Makes the next request that matches answer with an error status instead of being handled. */
  failNext(
    match: { method: string; path: RegExp },
    status: number,
    message?: string,
    headers?: Record<string, string>,
  ): void
  /**
   * Handles the next matching request (applying its mutation), then returns an error status
   * instead of the real answer: simulates a dropped response after GitHub applied a write.
   */
  failAfterNext(match: { method: string; path: RegExp }, status: number, message?: string): void
}

const TOKEN = 'test-token'
const LOGIN = 'panda-tester'

/**
 * Starts a local HTTP server that behaves like the parts of GitHub's REST API Pandabrew uses.
 *
 * It keeps repositories, files, Releases and assets in memory, checks the token, answers
 * asset downloads with a redirect to a "storage" URL that rejects the token (as GitHub's
 * does), and reports write conflicts the way GitHub does. The server stops when the test ends.
 *
 * @returns Handles to point Pandabrew at the server and to look at what it stored.
 */
export async function startFakeGitHub(): Promise<FakeGitHub> {
  const repos = new Map<string, FakeRepo>()
  const requests: FakeRequest[] = []
  const effects: { method: string; path: RegExp; run: () => void | Promise<void> }[] = []
  const failures: {
    method: string
    path: RegExp
    status: number
    message: string
    headers: Record<string, string>
  }[] = []
  const afterFailures: { method: string; path: RegExp; status: number; message: string }[] = []
  let nextId = 1000

  const server = http.createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      json(response, 500, { message: `fake GitHub crashed: ${String(error)}` })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )

  function addRepo(
    fullName: string,
    options: { private?: boolean; push?: boolean } = {},
  ): FakeRepo {
    const repo: FakeRepo = {
      fullName,
      private: options.private ?? true,
      push: options.push ?? true,
      files: new Map([['README.md', `# ${fullName.split('/')[1]}\n`]]),
      releases: [],
      tags: new Set(),
      commits: ['Initial commit'],
    }
    repos.set(fullName.toLowerCase(), repo)
    return repo
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', origin)
    const method = request.method ?? 'GET'
    const pathname = decodeURIComponent(url.pathname)
    const body = await readBody(request)
    requests.push({
      method,
      path: pathname,
      authorization: request.headers.authorization,
      contentLength: request.headers['content-length'],
      transferEncoding: request.headers['transfer-encoding'],
    })

    if (serveStorage(request, response, pathname)) return
    if (request.headers.authorization !== `Bearer ${TOKEN}`)
      return json(response, 401, { message: 'Bad credentials' })

    const effect = effects.findIndex(
      (entry) => entry.method === method && entry.path.test(pathname),
    )
    if (effect !== -1) await effects.splice(effect, 1)[0]?.run()

    const failure = failures.findIndex(
      (entry) => entry.method === method && entry.path.test(pathname),
    )
    if (failure !== -1) {
      const [entry] = failures.splice(failure, 1)
      response.writeHead(entry?.status ?? 500, {
        'content-type': 'application/json',
        ...entry?.headers,
      })
      response.end(JSON.stringify({ message: entry?.message ?? 'Injected failure' }))
      return
    }

    const afterIndex = afterFailures.findIndex(
      (entry) => entry.method === method && entry.path.test(pathname),
    )
    const afterFailure = afterIndex === -1 ? undefined : afterFailures.splice(afterIndex, 1)[0]
    // When simulating a lost response after a write, swallow the handler's reply and answer with the injected error instead.
    const sink: ServerResponse =
      afterFailure === undefined
        ? response
        : ({
            writeHead: () => sink,
            end: () => sink,
          } as unknown as ServerResponse)

    if (method === 'GET' && pathname === '/user') return json(response, 200, { login: LOGIN })
    if (createRepo(sink, method, pathname, body)) {
      if (afterFailure !== undefined)
        json(response, afterFailure.status, { message: afterFailure.message })
      return
    }

    const match = /^(\/uploads)?\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(pathname)
    const repo = repos.get((match?.[2] ?? '').toLowerCase())
    if (!match || !repo) return json(response, 404, { message: 'Not Found' })
    const call: Call = { request, response: sink, method, url, body, repo, rest: match[3] ?? '' }

    // The upload host knows one route.
    if (match[1] !== undefined) {
      if (!uploadAsset(call)) {
        json(response, 404, { message: 'Not Found' })
        return
      }
      if (afterFailure !== undefined)
        json(response, afterFailure.status, { message: afterFailure.message })
      return
    }
    if (method === 'GET' && call.rest === '') return json(response, 200, repoJson(repo))
    if (method !== 'GET' && !repo.push) {
      return json(response, 403, { message: 'Resource not accessible by personal access token' })
    }
    if (serveFiles(call) || serveReleases(call) || serveAssetDownload(call)) {
      if (afterFailure !== undefined)
        json(response, afterFailure.status, { message: afterFailure.message })
      return
    }
    return json(response, 404, { message: 'Not Found' })
  }

  /** One request to a repository, after the token and the repository were checked. */
  type Call = {
    request: IncomingMessage
    response: ServerResponse
    method: string
    url: URL
    body: Buffer
    repo: FakeRepo
    /** The path after `/repos/<owner>/<name>`. */
    rest: string
  }

  /** The storage host: it takes the signed URL alone and refuses a request that also carries the token. */
  function serveStorage(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ): boolean {
    const storage = /^\/_storage\/(\d+)$/.exec(pathname)
    if (!storage) return false
    if (request.headers.authorization !== undefined) {
      json(response, 400, { message: 'Only one auth mechanism allowed' })
      return true
    }
    const asset = findAsset(Number(storage[1]))
    if (!asset) {
      json(response, 404, { message: 'Not Found' })
      return true
    }
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': asset.content.length,
    })
    response.end(asset.content)
    return true
  }

  /** Creating a repository, for the user or for an organization. */
  function createRepo(
    response: ServerResponse,
    method: string,
    pathname: string,
    body: Buffer,
  ): boolean {
    const create = /^\/(?:user|orgs\/([^/]+))\/repos$/.exec(pathname)
    if (method !== 'POST' || !create) return false
    const owner = create[1] ?? LOGIN
    const input = JSON.parse(body.toString('utf8')) as { name: string; private?: boolean }
    const fullName = `${owner}/${input.name}`
    if (repos.has(fullName.toLowerCase())) {
      json(response, 422, { message: 'name already exists on this account' })
      return true
    }
    json(response, 201, repoJson(addRepo(fullName, { private: input.private ?? false })))
    return true
  }

  /** Reading a file or a folder, and writing a file with GitHub's conflict rules. */
  function serveFiles({ response, method, body, repo, rest }: Call): boolean {
    const contents = /^\/contents\/(.+)$/.exec(rest)
    if (!contents) return false
    const filePath = contents[1] ?? ''

    if (method === 'GET') {
      const text = repo.files.get(filePath)
      if (text !== undefined) {
        json(response, 200, {
          type: 'file',
          sha: sha1(text),
          content: Buffer.from(text, 'utf8').toString('base64'),
          encoding: 'base64',
        })
        return true
      }
      const children = [...repo.files.keys()].filter((file) => file.startsWith(`${filePath}/`))
      if (children.length === 0) {
        json(response, 404, { message: 'Not Found' })
        return true
      }
      json(
        response,
        200,
        children.map((file) => ({
          name: file.slice(filePath.length + 1),
          type: 'file',
          sha: sha1(repo.files.get(file) ?? ''),
        })),
      )
      return true
    }
    if (method === 'DELETE') {
      const input = JSON.parse(body.toString('utf8')) as { message: string; sha?: string }
      const existing = repo.files.get(filePath)
      if (existing === undefined) {
        json(response, 404, { message: 'Not Found' })
        return true
      }
      if (input.sha === undefined || input.sha !== sha1(existing)) {
        json(response, 409, { message: `${filePath} does not match ${input.sha ?? ''}` })
        return true
      }
      repo.files.delete(filePath)
      repo.commits.push(input.message)
      json(response, 200, { content: null })
      return true
    }
    if (method !== 'PUT') return false

    const input = JSON.parse(body.toString('utf8')) as {
      message: string
      content: string
      sha?: string
    }
    const existing = repo.files.get(filePath)
    // GitHub wants the blob SHA of the version being replaced, and only then.
    if (existing !== undefined && input.sha === undefined) {
      json(response, 422, { message: '"sha" wasn\'t supplied.' })
      return true
    }
    const stale = existing !== undefined ? input.sha !== sha1(existing) : input.sha !== undefined
    if (stale) {
      json(response, 409, { message: `${filePath} does not match ${input.sha}` })
      return true
    }
    const text = Buffer.from(input.content, 'base64').toString('utf8')
    repo.files.set(filePath, text)
    repo.commits.push(input.message)
    json(response, existing === undefined ? 201 : 200, { content: { sha: sha1(text) } })
    return true
  }

  /** Creating, finding and deleting Releases, and deleting tags. */
  function serveReleases({ response, method, body, repo, rest }: Call): boolean {
    if (method === 'POST' && rest === '/releases') {
      const input = JSON.parse(body.toString('utf8')) as {
        tag_name: string
        name: string
        body: string
      }
      // GitHub rejects a duplicate Release on the same tag, but allows attaching a Release to a bare git tag.
      if (repo.releases.some((candidate) => candidate.tag === input.tag_name)) {
        json(response, 422, {
          message: 'Validation Failed',
          errors: [{ resource: 'Release', code: 'already_exists', field: 'tag_name' }],
        })
        return true
      }
      const release: FakeRelease = {
        id: nextId++,
        tag: input.tag_name,
        name: input.name,
        body: input.body,
        assets: [],
      }
      repo.releases.push(release)
      repo.tags.add(release.tag)
      json(response, 201, releaseJson(release))
      return true
    }
    const byTag = /^\/releases\/tags\/(.+)$/.exec(rest)
    if (method === 'GET' && byTag) {
      const tag = decodeURIComponent(byTag[1] ?? '')
      const release = repo.releases.find((candidate) => candidate.tag === tag)
      if (release) json(response, 200, releaseJson(release))
      else json(response, 404, { message: 'Not Found' })
      return true
    }
    const byId = /^\/releases\/(\d+)$/.exec(rest)
    if (method === 'DELETE' && byId) {
      repo.releases = repo.releases.filter((candidate) => candidate.id !== Number(byId[1]))
      response.writeHead(204).end()
      return true
    }
    const singleTagRef = /^\/git\/ref\/tags\/(.+)$/.exec(rest)
    if (method === 'GET' && singleTagRef) {
      const tag = decodeURIComponent(singleTagRef[1] ?? '')
      if (repo.tags.has(tag)) json(response, 200, { ref: `refs/tags/${tag}` })
      else json(response, 404, { message: 'Not Found' })
      return true
    }
    const tagRef = /^\/git\/refs\/tags\/(.+)$/.exec(rest)
    if (method === 'DELETE' && tagRef) {
      if (repo.tags.delete(decodeURIComponent(tagRef[1] ?? ''))) response.writeHead(204).end()
      else json(response, 422, { message: 'Reference does not exist' })
      return true
    }
    return false
  }

  /** Storing an uploaded asset on a Release. */
  function uploadAsset({ response, method, url, body, repo, rest }: Call): boolean {
    const upload = /^\/releases\/(\d+)\/assets$/.exec(rest)
    if (method !== 'POST' || !upload) return false
    const release = repo.releases.find((candidate) => candidate.id === Number(upload[1]))
    const name = url.searchParams.get('name') ?? ''
    if (!release) {
      json(response, 404, { message: 'Not Found' })
      return true
    }
    if (release.assets.some((asset) => asset.name === name)) {
      json(response, 422, { message: 'already_exists' })
      return true
    }
    const asset = { id: nextId++, name, content: body }
    release.assets.push(asset)
    json(response, 201, { id: asset.id, name, size: body.length })
    return true
  }

  /** Answering an asset download with a redirect to the storage host, as GitHub does. */
  function serveAssetDownload({ request, response, method, repo, rest }: Call): boolean {
    const download = /^\/releases\/assets\/(\d+)$/.exec(rest)
    if (method !== 'GET' || !download) return false
    const asset = repo.releases
      .flatMap((release) => release.assets)
      .find((candidate) => candidate.id === Number(download[1]))
    if (!asset) {
      json(response, 404, { message: 'Not Found' })
      return true
    }
    if (!(request.headers.accept ?? '').includes('application/octet-stream')) {
      json(response, 200, { id: asset.id, name: asset.name, size: asset.content.length })
      return true
    }
    response.writeHead(302, { location: `${origin}/_storage/${asset.id}` }).end()
    return true
  }

  function findAsset(id: number): { content: Buffer } | undefined {
    for (const repo of repos.values()) {
      const asset = repo.releases
        .flatMap((release) => release.assets)
        .find((candidate) => candidate.id === id)
      if (asset) return asset
    }
    return undefined
  }

  return {
    apiUrl: origin,
    uploadsUrl: `${origin}/uploads`,
    token: TOKEN,
    login: LOGIN,
    requests,
    addRepo,
    repo(fullName) {
      const repo = repos.get(fullName.toLowerCase())
      if (!repo) throw new Error(`fake GitHub has no repository ${fullName}`)
      return repo
    },
    hasRepo: (fullName) => repos.has(fullName.toLowerCase()),
    beforeNext(match, effect) {
      effects.push({ ...match, run: effect })
    },
    failNext(match, status, message = 'Injected failure', headers = {}) {
      failures.push({ ...match, status, message, headers })
    },
    failAfterNext(match, status, message = 'Bad Gateway') {
      afterFailures.push({ ...match, status, message })
    },
  }
}

function repoJson(repo: FakeRepo): unknown {
  return {
    full_name: repo.fullName,
    private: repo.private,
    default_branch: 'main',
    permissions: { push: repo.push },
  }
}

function releaseJson(release: FakeRelease): unknown {
  return {
    id: release.id,
    tag_name: release.tag,
    name: release.name,
    assets: release.assets.map((asset) => ({
      id: asset.id,
      name: asset.name,
      size: asset.content.length,
    })),
  }
}

function sha1(text: string): string {
  return createHash('sha1').update(text).digest('hex')
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks)))
    request.on('error', reject)
  })
}

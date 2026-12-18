import { createHash } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  symlink,
  writeFile,
} from 'node:fs/promises'
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

import { expect, onTestFinished, test } from 'vite-plus/test'

import { isBareUpgradeInvocation } from '../../cli.ts'
import type { ExecResult } from '../../core/exec.ts'
import { silentReporter } from '../../core/reporter.ts'
import type { Reporter } from '../../core/reporter.ts'
import { makeBin, tempDir } from '../../../tests/support/fixtures.ts'
import {
  detectInstallation,
  isNewerVersion,
  isSelfUpdateDisabled,
  updateSelf,
} from './self-update.ts'

async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return origin
}

function recordingReporter(): {
  reporter: Reporter
  events: string[]
  progressFinished: boolean
} {
  const state = { events: [] as string[], progressFinished: false }
  const reporter: Reporter = {
    step: (message) => state.events.push(`step:${message}`),
    done: (message) => state.events.push(`done:${message}`),
    note: (message) => state.events.push(`note:${message}`),
    warn: (message) => state.events.push(`warn:${message}`),
    success: (message) => state.events.push(`success:${message}`),
    progress: (label, totalBytes) => {
      state.events.push(`progress:${label}:${totalBytes}`)
      return {
        update() {},
        finish() {
          state.progressFinished = true
          state.events.push(`progress-finish:${label}`)
        },
      }
    },
  }
  return {
    reporter,
    events: state.events,
    get progressFinished() {
      return state.progressFinished
    },
  }
}

function makeGzippedBinary(version: string): { script: string; gzipped: Buffer; sha256: string } {
  const script = `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; else echo "run ${version}"; fi\n`
  const gzipped = gzipSync(Buffer.from(script, 'utf8'))
  const sha256 = createHash('sha256').update(gzipped).digest('hex')
  return { script, gzipped, sha256 }
}

test('compares SemVer 2.0.0 versions numerically, handles prereleases, and rejects invalid strings', () => {
  // Arrange
  const newerCases: [string, string][] = [
    ['1.0.0', '0.9.9'],
    ['0.2.0', '0.1.9'],
    ['0.1.2', '0.1.1'],
    ['0.10.0', '0.2.0'],
    ['1.0.0', '1.0.0-alpha'],
    ['1.0.0-alpha.1', '1.0.0-alpha'],
    ['1.0.0-alpha.beta', '1.0.0-alpha.1'],
    ['1.0.0-beta', '1.0.0-alpha.beta'],
    ['1.0.0-beta.11', '1.0.0-beta.2'],
    ['1.0.0-rc.1', '1.0.0-beta.11'],
    ['0.1.2+build.1', '0.1.1+build.9'],
  ]
  const notNewerCases: [string, string][] = [
    ['0.1.1', '0.1.1'],
    ['0.1.0', '0.1.1'],
    ['0.2.0', '0.10.0'],
    ['1.0.0-alpha', '1.0.0'],
    ['1.0.0-beta.2', '1.0.0-beta.11'],
    ['0.1.1+build.2', '0.1.1+build.1'],
    ['v0.2.0', '0.1.1'],
    ['0.2', '0.1.1'],
    ['01.0.0', '0.1.1'],
    ['1.0.0-01', '1.0.0-0'],
    ['', '0.1.1'],
    ['0.2.0', 'not-a-version'],
  ]

  // Act
  const newerResults = newerCases.map(([candidate, current]) => isNewerVersion(candidate, current))
  const notNewerResults = notNewerCases.map(([candidate, current]) =>
    isNewerVersion(candidate, current),
  )

  // Assert
  expect(newerResults).toEqual(newerCases.map(() => true))
  expect(notNewerResults).toEqual(notNewerCases.map(() => false))
})

test('detects standalone binaries through the pandabrew symlink and resolves the real executable path', async () => {
  // Arrange
  const dir = await tempDir('detect-binary')
  const realBinary = await makeBin(dir, 'panda', '#!/bin/sh\necho 0.1.1\n')
  const aliasLink = path.join(dir, 'pandabrew')
  await symlink('panda', aliasLink)

  // Act
  const detected = detectInstallation({
    binaryTarget: 'darwin-arm64',
    execPath: aliasLink,
    entryPath: undefined,
    env: {},
  })

  // Assert
  expect(detected).toEqual({
    kind: 'binary',
    target: 'darwin-arm64',
    executablePath: realBinary,
  })
})

test('detects global npm, pnpm, and bun installs while classifying project-local installs, ephemeral runners, and local builds as local', () => {
  // Arrange
  const cases = [
    {
      entryPath: '/opt/homebrew/lib/node_modules/pandabrew/dist/bin.mjs',
      env: {},
      expected: {
        kind: 'package-manager',
        manager: 'npm',
        packageName: 'pandabrew',
        packageJsonPath: '/opt/homebrew/lib/node_modules/pandabrew/package.json',
      },
    },
    {
      entryPath: '/opt/homebrew/lib/node_modules/pandabrew/dist/bin.mjs',
      env: { npm_config_user_agent: 'pnpm/12.23.0 npm/? node/v24.0.0 darwin arm64' },
      expected: {
        kind: 'package-manager',
        manager: 'npm',
        packageName: 'pandabrew',
        packageJsonPath: '/opt/homebrew/lib/node_modules/pandabrew/package.json',
      },
    },
    {
      entryPath: '/custom/npm-prefix/node_modules/pandabrew/dist/bin.mjs',
      env: { npm_config_prefix: '/custom/npm-prefix' },
      expected: {
        kind: 'package-manager',
        manager: 'npm',
        packageName: 'pandabrew',
        packageJsonPath: '/custom/npm-prefix/node_modules/pandabrew/package.json',
      },
    },
    {
      entryPath:
        '/Users/you/Library/pnpm/global/5/.pnpm/pandabrew@0.1.1/node_modules/pandabrew/dist/bin.mjs',
      env: {},
      expected: {
        kind: 'package-manager',
        manager: 'pnpm',
        packageName: 'pandabrew',
        packageJsonPath: '/Users/you/Library/pnpm/global/5/node_modules/pandabrew/package.json',
      },
    },
    {
      entryPath:
        '/Users/you/Library/pnpm/global/5/node_modules/.pnpm/pandabrew@0.1.1/node_modules/pandabrew/dist/bin.mjs',
      env: {},
      expected: {
        kind: 'package-manager',
        manager: 'pnpm',
        packageName: 'pandabrew',
        packageJsonPath: '/Users/you/Library/pnpm/global/5/node_modules/pandabrew/package.json',
      },
    },
    {
      entryPath: '/Users/you/.local/share/pnpm/global/5/node_modules/pandabrew/dist/bin.mjs',
      env: {},
      expected: {
        kind: 'package-manager',
        manager: 'pnpm',
        packageName: 'pandabrew',
        packageJsonPath:
          '/Users/you/.local/share/pnpm/global/5/node_modules/pandabrew/package.json',
      },
    },
    {
      entryPath: '/Users/you/.bun/install/global/node_modules/pandabrew/dist/bin.mjs',
      env: {},
      expected: {
        kind: 'package-manager',
        manager: 'bun',
        packageName: 'pandabrew',
        packageJsonPath: '/Users/you/.bun/install/global/node_modules/pandabrew/package.json',
      },
    },
    {
      entryPath: '/Users/you/project/node_modules/pandabrew/dist/bin.mjs',
      env: {},
      expected: { kind: 'local', reason: 'running from a local installation' },
    },
    {
      entryPath: '/Users/you/project/node_modules/pandabrew/dist/bin.mjs',
      env: { npm_config_user_agent: 'pnpm/12.23.0 npm/? node/v24.0.0 darwin arm64' },
      expected: { kind: 'local', reason: 'running from a local installation' },
    },
    {
      entryPath:
        '/Users/you/project/node_modules/.pnpm/pandabrew@0.1.1/node_modules/pandabrew/dist/bin.mjs',
      env: {},
      expected: { kind: 'local', reason: 'running from a local installation' },
    },
    {
      entryPath: '/custom/global/node_modules/pandabrew/dist/bin.mjs',
      env: { npm_execpath: '/Users/you/.bun/bin/bun' },
      expected: { kind: 'local', reason: 'running from a local installation' },
    },
    {
      entryPath: '/Users/you/.npm/_npx/1234/node_modules/pandabrew/dist/bin.mjs',
      env: {},
      expected: { kind: 'local', reason: 'running from a temporary package runner' },
    },
    {
      entryPath: '/Users/you/Library/Caches/pnpm/dlx/abc/node_modules/pandabrew/dist/bin.mjs',
      env: {},
      expected: { kind: 'local', reason: 'running from a temporary package runner' },
    },
    {
      entryPath:
        '/Users/you/.bun/install/cache/pandabrew@0.1.1/node_modules/pandabrew/dist/bin.mjs',
      env: {},
      expected: { kind: 'local', reason: 'running from a temporary package runner' },
    },
    {
      entryPath: '/tmp/bunx-501-pandabrew@latest/node_modules/pandabrew/dist/bin.mjs',
      env: {},
      expected: { kind: 'local', reason: 'running from a temporary package runner' },
    },
    {
      entryPath: '/Users/you/pandabrew/src/bin.ts',
      env: {},
      expected: { kind: 'local', reason: 'running from a local build' },
    },
    {
      entryPath: '/Users/you/pandabrew/dist/bin.mjs',
      env: {},
      expected: { kind: 'local', reason: 'running from a local build' },
    },
    {
      entryPath: undefined,
      env: {},
      expected: { kind: 'local', reason: 'running from a local build' },
    },
  ]

  // Act
  const results = cases.map((entry) =>
    detectInstallation({
      binaryTarget: undefined,
      execPath: process.execPath,
      entryPath: entry.entryPath,
      env: entry.env,
    }),
  )

  // Assert
  expect(results).toEqual(cases.map((entry) => entry.expected))
})

test('recognizes bare upgrade invocations and leaves targeted or meta invocations untouched', () => {
  // Arrange
  const bareCases = [
    ['upgrade'],
    ['upgrade', '-f'],
    ['upgrade', '--force'],
    ['upgrade', '--format', 'json'],
    ['upgrade', '--format=json'],
    ['--json', 'upgrade'],
    ['upgrade', '--full-output'],
  ]
  const nonBareCases = [
    ['upgrade', 'tableminus'],
    ['upgrade', '--', 'tableminus'],
    ['upgrade', '--help'],
    ['upgrade', '-h'],
    ['upgrade', '--update'],
    ['--update'],
    ['--incur-update-check'],
    ['list'],
    [],
  ]

  // Act
  const bareResults = bareCases.map((argv) => isBareUpgradeInvocation(argv))
  const nonBareResults = nonBareCases.map((argv) => isBareUpgradeInvocation(argv))

  // Assert
  expect(bareResults).toEqual(bareCases.map(() => true))
  expect(nonBareResults).toEqual(nonBareCases.map(() => false))
})

test('updates a standalone binary atomically while keeping its pandabrew symlink intact and cleaning up temp files', async () => {
  // Arrange
  const dir = await tempDir('binary-update')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const aliasLink = path.join(dir, 'pandabrew')
  await symlink('panda', aliasLink)
  const nextBinary = makeGzippedBinary('0.2.0')
  const { reporter, events } = recordingReporter()
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-02T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: nextBinary.gzipped.length,
                browser_download_url: `${origin}/downloads/panda-darwin-arm64.gz`,
                digest: `sha256:${nextBinary.sha256}`,
              },
            ],
          },
        ]),
      )
      return
    }
    if (request.url === '/downloads/panda-darwin-arm64.gz') {
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(nextBinary.gzipped.length),
      })
      response.end(nextBinary.gzipped)
      return
    }
    response.writeHead(404).end()
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: detectInstallation({
      binaryTarget: 'darwin-arm64',
      execPath: aliasLink,
      entryPath: undefined,
      env: {},
    }),
    reporter,
    releaseApiUrl: origin,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'updated',
    method: 'binary',
    previous: '0.1.1',
    version: '0.2.0',
    target: binaryPath,
  })
  expect(await readFile(binaryPath, 'utf8')).toBe(nextBinary.script)
  expect((await lstat(aliasLink)).isSymbolicLink()).toBe(true)
  expect(await readlink(aliasLink)).toBe('panda')
  expect((await readdir(dir)).sort()).toEqual(['panda', 'pandabrew'])
  expect(events).toEqual([
    'step:Updating Pandabrew 0.1.1 → 0.2.0',
    `progress:Downloaded panda-darwin-arm64.gz:${nextBinary.gzipped.length}`,
    'progress-finish:Downloaded panda-darwin-arm64.gz',
    `done:${binaryPath}`,
    'success:Pandabrew updated to 0.2.0',
  ])
})

test('falls back to SHA256SUMS when asset.digest is absent and omits Authorization on asset downloads', async () => {
  // Arrange
  const dir = await tempDir('binary-sha256sums')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const nextBinary = makeGzippedBinary('0.2.0')
  const seenAuthHeaders: Record<string, string | undefined> = {}
  const origin = await startServer((request, response) => {
    const pathname = request.url ?? ''
    seenAuthHeaders[pathname] = request.headers.authorization
    if (pathname === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-02T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: nextBinary.gzipped.length,
                browser_download_url: `${origin}/downloads/panda-darwin-arm64.gz`,
              },
              {
                name: 'SHA256SUMS',
                size: 100,
                browser_download_url: `${origin}/downloads/SHA256SUMS`,
              },
            ],
          },
        ]),
      )
      return
    }
    if (pathname === '/downloads/SHA256SUMS') {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end(`${nextBinary.sha256}  panda-darwin-arm64.gz\n`)
      return
    }
    if (pathname === '/downloads/panda-darwin-arm64.gz') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      response.end(nextBinary.gzipped)
      return
    }
    response.writeHead(404).end()
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
    trustedTokenOrigin: origin,
    githubToken: 'secret-token',
  })

  // Assert
  expect(outcome).toEqual({
    status: 'updated',
    method: 'binary',
    previous: '0.1.1',
    version: '0.2.0',
    target: binaryPath,
  })
  expect(seenAuthHeaders['/repos/laststance/pandabrew/releases?per_page=100']).toBe(
    'Bearer secret-token',
  )
  expect(seenAuthHeaders['/downloads/SHA256SUMS']).toBeUndefined()
  expect(seenAuthHeaders['/downloads/panda-darwin-arm64.gz']).toBeUndefined()
})

test('never sends the GitHub token to a non-default releaseApiUrl origin', async () => {
  // Arrange
  const dir = await tempDir('binary-untrusted-origin')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const authHeadersSeen: (string | undefined)[] = []
  const origin = await startServer((request, response) => {
    authHeadersSeen.push(request.headers.authorization)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify([]))
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
    githubToken: 'secret-token',
  })

  // Assert
  expect(outcome).toEqual({ status: 'current', method: 'binary', version: '0.1.1' })
  expect(authHeadersSeen).toEqual([undefined])
})

test('returns current without downloading when the standalone binary is already on the latest or newer version', async () => {
  // Arrange
  const dir = await tempDir('binary-current')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.2.0"\n')
  let downloadCalls = 0
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-02T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: 10,
                browser_download_url: `${origin}/downloads/panda-darwin-arm64.gz`,
                digest: `sha256:${'a'.repeat(64)}`,
              },
            ],
          },
        ]),
      )
      return
    }
    downloadCalls++
    response.writeHead(500).end()
  })

  // Act
  const same = await updateSelf({
    currentVersion: '0.2.0',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
  })
  const newer = await updateSelf({
    currentVersion: '0.3.0',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
  })

  // Assert
  expect(same).toEqual({ status: 'current', method: 'binary', version: '0.2.0' })
  expect(newer).toEqual({ status: 'current', method: 'binary', version: '0.3.0' })
  expect(downloadCalls).toBe(0)
})

test('fails with CHECKSUM_MISMATCH and leaves the original binary intact when the download is tampered', async () => {
  // Arrange
  const dir = await tempDir('binary-tampered')
  const originalContent = '#!/bin/sh\necho "0.1.1"\n'
  const binaryPath = await makeBin(dir, 'panda', originalContent)
  const validBinary = makeGzippedBinary('0.2.0')
  const tamperedBinary = makeGzippedBinary('0.2.0-tampered')
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-02T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: tamperedBinary.gzipped.length,
                browser_download_url: `${origin}/downloads/panda-darwin-arm64.gz`,
                digest: `sha256:${validBinary.sha256}`,
              },
            ],
          },
        ]),
      )
      return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.end(tamperedBinary.gzipped)
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
  })

  // Assert
  expect(outcome).toMatchObject({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'CHECKSUM_MISMATCH',
  })
  expect(await readFile(binaryPath, 'utf8')).toBe(originalContent)
  expect(await readdir(dir)).toEqual(['panda'])
})

test('fails with SYSTEM_ERROR and keeps the original binary when the staged binary reports the wrong version', async () => {
  // Arrange
  const dir = await tempDir('binary-wrong-version')
  const originalContent = '#!/bin/sh\necho "0.1.1"\n'
  const binaryPath = await makeBin(dir, 'panda', originalContent)
  const mismatchedBinary = makeGzippedBinary('0.1.9')
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-02T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: mismatchedBinary.gzipped.length,
                browser_download_url: `${origin}/downloads/panda-darwin-arm64.gz`,
                digest: `sha256:${mismatchedBinary.sha256}`,
              },
            ],
          },
        ]),
      )
      return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.end(mismatchedBinary.gzipped)
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
  })

  // Assert
  expect(outcome).toMatchObject({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: 'Downloaded binary reported version "0.1.9", expected "0.2.0".',
  })
  expect(await readFile(binaryPath, 'utf8')).toBe(originalContent)
  expect(await readdir(dir)).toEqual(['panda'])
})

test('fails fast without downloading when the executable folder is not writable', async () => {
  // Arrange
  const dir = await tempDir('binary-readonly')
  const readonlyDir = path.join(dir, 'bin')
  await mkdir(readonlyDir, { recursive: true })
  const binaryPath = await makeBin(readonlyDir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  await chmod(readonlyDir, 0o555)
  onTestFinished(async () => {
    await chmod(readonlyDir, 0o755)
  })
  let downloadCalls = 0
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-02T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: 100,
                browser_download_url: `${origin}/downloads/panda-darwin-arm64.gz`,
                digest: `sha256:${'b'.repeat(64)}`,
              },
            ],
          },
        ]),
      )
      return
    }
    downloadCalls++
    response.writeHead(200).end()
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: `No permission to write ${binaryPath}.`,
    hint: 'Update permissions or reinstall Pandabrew into a writable folder.',
  })
  expect(downloadCalls).toBe(0)
})

test('retries unauthenticated when the GitHub token gets 401 or 403 on the public releases endpoint', async () => {
  // Arrange
  const dir = await tempDir('binary-auth-fallback')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const authHeadersSeen: (string | undefined)[] = []
  const origin = await startServer((request, response) => {
    authHeadersSeen.push(request.headers.authorization)
    if (request.headers.authorization !== undefined) {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ message: 'Bad credentials' }))
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify([]))
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
    trustedTokenOrigin: origin,
    githubToken: 'expired-token',
  })

  // Assert
  expect(outcome).toEqual({ status: 'current', method: 'binary', version: '0.1.1' })
  expect(authHeadersSeen).toEqual(['Bearer expired-token', undefined])
})

test('aborts a stalled binary download via the idle timeout and cleans up temporary files', async () => {
  // Arrange
  const dir = await tempDir('binary-stall')
  const originalContent = '#!/bin/sh\necho "0.1.1"\n'
  const binaryPath = await makeBin(dir, 'panda', originalContent)
  const tracker = recordingReporter()
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-02T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: 100,
                browser_download_url: `${origin}/downloads/stalled.gz`,
                digest: `sha256:${'c'.repeat(64)}`,
              },
            ],
          },
        ]),
      )
      return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '100' })
    response.write(Buffer.from('partial'))
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: tracker.reporter,
    releaseApiUrl: origin,
    idleTimeoutMs: 120,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'GITHUB_ERROR',
    message: 'The download stalled with no progress for 120ms.',
    hint: 'Check the network connection and try again.',
  })
  expect(tracker.progressFinished).toBe(false)
  expect(await readFile(binaryPath, 'utf8')).toBe(originalContent)
  expect(await readdir(dir)).toEqual(['panda'])
})

test('rejects a cross-origin pagination Link header when listing Pandabrew releases', async () => {
  // Arrange
  const dir = await tempDir('binary-cross-origin')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const origin = await startServer((_request, response) => {
    response.writeHead(200, {
      'content-type': 'application/json',
      link: '<https://evil.example/releases?page=2>; rel="next"',
    })
    response.end(JSON.stringify([]))
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'GITHUB_ERROR',
    message: 'GitHub returned an invalid pagination URL.',
    hint: undefined,
  })
})

test('skips drafts, prereleases, and missing-target releases while picking the highest stable release across pages', async () => {
  // Arrange
  const dir = await tempDir('binary-selection')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const v020 = makeGzippedBinary('0.2.0')
  const v0100 = makeGzippedBinary('0.10.0')
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, {
        'content-type': 'application/json',
        link: `<${origin}/repos/laststance/pandabrew/releases?per_page=100&page=2>; rel="next"`,
      })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v9.0.0',
            draft: true,
            prerelease: false,
            published_at: '2026-01-05T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: 10,
                browser_download_url: `${origin}/downloads/draft.gz`,
                digest: `sha256:${'d'.repeat(64)}`,
              },
            ],
          },
          {
            tag_name: 'v8.0.0',
            draft: false,
            prerelease: true,
            published_at: '2026-01-05T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: 10,
                browser_download_url: `${origin}/downloads/pre.gz`,
                digest: `sha256:${'e'.repeat(64)}`,
              },
            ],
          },
          {
            tag_name: 'v7.0.0',
            draft: false,
            prerelease: false,
            published_at: null,
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: 10,
                browser_download_url: `${origin}/downloads/unpub.gz`,
                digest: `sha256:${'f'.repeat(64)}`,
              },
            ],
          },
          {
            tag_name: 'v6.0.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-04T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-x64.gz',
                size: 10,
                browser_download_url: `${origin}/downloads/x64.gz`,
                digest: `sha256:${'a'.repeat(64)}`,
              },
            ],
          },
          {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-02T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: v020.gzipped.length,
                browser_download_url: `${origin}/downloads/v0.2.0.gz`,
                digest: `sha256:${v020.sha256}`,
              },
            ],
          },
        ]),
      )
      return
    }
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100&page=2') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.10.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-03T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: v0100.gzipped.length,
                browser_download_url: `${origin}/downloads/v0.10.0.gz`,
                digest: `sha256:${v0100.sha256}`,
              },
            ],
          },
        ]),
      )
      return
    }
    if (request.url === '/downloads/v0.10.0.gz') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      response.end(v0100.gzipped)
      return
    }
    response.writeHead(404).end()
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'updated',
    method: 'binary',
    previous: '0.1.1',
    version: '0.10.0',
    target: binaryPath,
  })
  expect(await readFile(binaryPath, 'utf8')).toBe(v0100.script)
})

test('returns current without running the package manager when npm latest is not newer', async () => {
  // Arrange
  const dir = await tempDir('pm-current')
  const packageJsonPath = path.join(dir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const origin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: '0.1.1' } }))
  })
  const calls: string[] = []
  const runExec = async (command: string, args: string[]): Promise<ExecResult> => {
    calls.push(`${command} ${args.join(' ')}`)
    return { code: 0, stdout: '', stderr: '' }
  }

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'npm',
      packageName: 'pandabrew',
      packageJsonPath,
    },
    reporter: silentReporter,
    npmRegistryUrl: origin,
    runExec,
  })

  // Assert
  expect(outcome).toEqual({ status: 'current', method: 'npm', version: '0.1.1' })
  expect(calls).toEqual([])
})

test('runs the exact global install command with --registry for custom registries and verifies package.json', async () => {
  // Arrange
  const dir = await tempDir('pm-custom-registry')
  const npmManifest = path.join(dir, 'npm-package.json')
  const pnpmManifest = path.join(dir, 'pnpm-package.json')
  const bunManifest = path.join(dir, 'bun-package.json')
  await Promise.all([
    writeFile(npmManifest, JSON.stringify({ name: 'pandabrew', version: '0.1.1' })),
    writeFile(pnpmManifest, JSON.stringify({ name: 'pandabrew', version: '0.1.1' })),
    writeFile(bunManifest, JSON.stringify({ name: 'pandabrew', version: '0.1.1' })),
  ])
  const origin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: '0.2.0' } }))
  })
  const calls: { command: string; args: string[] }[] = []
  const manifestsByCommand: Record<string, string> = {
    npm: npmManifest,
    pnpm: pnpmManifest,
    bun: bunManifest,
  }
  const runExec = async (command: string, args: string[]): Promise<ExecResult> => {
    calls.push({ command, args })
    const manifestPath = manifestsByCommand[command]
    if (manifestPath !== undefined) {
      await writeFile(manifestPath, JSON.stringify({ name: 'pandabrew', version: '0.2.0' }))
    }
    return { code: 0, stdout: '', stderr: '' }
  }

  // Act
  const npmResult = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'npm',
      packageName: 'pandabrew',
      packageJsonPath: npmManifest,
    },
    reporter: silentReporter,
    npmRegistryUrl: origin,
    runExec,
  })
  const pnpmResult = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'pnpm',
      packageName: 'pandabrew',
      packageJsonPath: pnpmManifest,
    },
    reporter: silentReporter,
    npmRegistryUrl: origin,
    runExec,
  })
  const bunResult = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'bun',
      packageName: 'pandabrew',
      packageJsonPath: bunManifest,
    },
    reporter: silentReporter,
    npmRegistryUrl: origin,
    runExec,
  })

  // Assert
  expect(calls).toEqual([
    { command: 'npm', args: ['install', '--global', 'pandabrew@0.2.0', `--registry=${origin}`] },
    { command: 'pnpm', args: ['add', '--global', 'pandabrew@0.2.0', `--registry=${origin}`] },
    { command: 'bun', args: ['add', '--global', 'pandabrew@0.2.0', `--registry=${origin}`] },
  ])
  expect(npmResult).toEqual({
    status: 'updated',
    method: 'npm',
    previous: '0.1.1',
    version: '0.2.0',
    target: `npm install --global pandabrew@0.2.0 --registry=${origin}`,
  })
  expect(pnpmResult).toEqual({
    status: 'updated',
    method: 'pnpm',
    previous: '0.1.1',
    version: '0.2.0',
    target: `pnpm add --global pandabrew@0.2.0 --registry=${origin}`,
  })
  expect(bunResult).toEqual({
    status: 'updated',
    method: 'bun',
    previous: '0.1.1',
    version: '0.2.0',
    target: `bun add --global pandabrew@0.2.0 --registry=${origin}`,
  })
})

test('omits --registry when updating from the default npm registry', async () => {
  // Arrange
  const dir = await tempDir('pm-default-registry')
  const packageJsonPath = path.join(dir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const calls: { command: string; args: string[] }[] = []
  const runExec = async (command: string, args: string[]): Promise<ExecResult> => {
    calls.push({ command, args })
    await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.2.0' }))
    return { code: 0, stdout: '', stderr: '' }
  }
  const originalFetch = globalThis.fetch
  const requestedUrls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (typeof input === 'string') requestedUrls.push(input)
    else if (input instanceof URL) requestedUrls.push(input.href)
    else requestedUrls.push(input.url)
    return new Response(JSON.stringify({ 'dist-tags': { latest: '0.2.0' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  // Act
  let outcome: Awaited<ReturnType<typeof updateSelf>>
  try {
    outcome = await updateSelf({
      currentVersion: '0.1.1',
      install: {
        kind: 'package-manager',
        manager: 'npm',
        packageName: 'pandabrew',
        packageJsonPath,
      },
      reporter: silentReporter,
      runExec,
    })
  } finally {
    globalThis.fetch = originalFetch
  }

  // Assert
  expect(requestedUrls).toEqual(['https://registry.npmjs.org/pandabrew'])
  expect(calls).toEqual([{ command: 'npm', args: ['install', '--global', 'pandabrew@0.2.0'] }])
  expect(outcome).toEqual({
    status: 'updated',
    method: 'npm',
    previous: '0.1.1',
    version: '0.2.0',
    target: 'npm install --global pandabrew@0.2.0',
  })
})

test('fails with SYSTEM_ERROR when the package manager exits zero without updating this installation', async () => {
  // Arrange
  const dir = await tempDir('pm-unverified')
  const staleManifest = path.join(dir, 'package.json')
  const missingManifest = path.join(dir, 'missing-package.json')
  await writeFile(staleManifest, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const origin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: '0.2.0' } }))
  })
  const noopExec = async (): Promise<ExecResult> => ({ code: 0, stdout: '', stderr: '' })

  // Act
  const staleOutcome = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'npm',
      packageName: 'pandabrew',
      packageJsonPath: staleManifest,
    },
    reporter: silentReporter,
    npmRegistryUrl: origin,
    runExec: noopExec,
  })
  const missingOutcome = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'npm',
      packageName: 'pandabrew',
      packageJsonPath: missingManifest,
    },
    reporter: silentReporter,
    npmRegistryUrl: origin,
    runExec: noopExec,
  })

  // Assert
  expect(staleOutcome).toEqual({
    status: 'failed',
    method: 'npm',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: `npm install --global pandabrew@0.2.0 --registry=${origin} finished, but this installation is still on 0.1.1 (expected 0.2.0).`,
    hint: `Run \`npm install --global pandabrew@0.2.0 --registry=${origin}\` yourself and check which \`panda\` is on your PATH.`,
  })
  expect(missingOutcome).toEqual({
    status: 'failed',
    method: 'npm',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: `npm install --global pandabrew@0.2.0 --registry=${origin} finished, but could not verify ${missingManifest}.`,
    hint: `Run \`npm install --global pandabrew@0.2.0 --registry=${origin}\` yourself and check which \`panda\` is on your PATH.`,
  })
})

test('fails with SYSTEM_ERROR when the npm registry omits dist-tags.latest or returns an invalid SemVer', async () => {
  // Arrange
  const dir = await tempDir('pm-invalid-metadata')
  const packageJsonPath = path.join(dir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const emptyOrigin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({}))
  })
  const invalidTagOrigin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: 'unknown' } }))
  })

  // Act
  const emptyOutcome = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'npm',
      packageName: 'pandabrew',
      packageJsonPath,
    },
    reporter: silentReporter,
    npmRegistryUrl: emptyOrigin,
  })
  const invalidTagOutcome = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'npm',
      packageName: 'pandabrew',
      packageJsonPath,
    },
    reporter: silentReporter,
    npmRegistryUrl: invalidTagOrigin,
  })

  // Assert
  expect(emptyOutcome).toEqual({
    status: 'failed',
    method: 'npm',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: 'The npm registry returned invalid metadata for pandabrew.',
    hint: undefined,
  })
  expect(invalidTagOutcome).toEqual({
    status: 'failed',
    method: 'npm',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: 'The npm registry returned invalid metadata for pandabrew.',
    hint: undefined,
  })
})

test('returns SYSTEM_ERROR with an actionable hint when the package manager exits non-zero or the npm registry fails', async () => {
  // Arrange
  const dir = await tempDir('pm-failed')
  const packageJsonPath = path.join(dir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const okOrigin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: '0.2.0' } }))
  })
  const failingOrigin = await startServer((_request, response) => {
    response.writeHead(503).end('unavailable')
  })
  const failingExec = async (): Promise<ExecResult> => ({
    code: 1,
    stdout: '',
    stderr: 'EACCES: permission denied\n',
  })

  // Act
  const commandFailed = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'pnpm',
      packageName: 'pandabrew',
      packageJsonPath,
    },
    reporter: silentReporter,
    npmRegistryUrl: okOrigin,
    runExec: failingExec,
  })
  const registryFailed = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'npm',
      packageName: 'pandabrew',
      packageJsonPath,
    },
    reporter: silentReporter,
    npmRegistryUrl: failingOrigin,
  })

  // Assert
  expect(commandFailed).toEqual({
    status: 'failed',
    method: 'pnpm',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: `pnpm add --global pandabrew@0.2.0 --registry=${okOrigin} failed: EACCES: permission denied`,
    hint: `Run \`pnpm add --global pandabrew@0.2.0 --registry=${okOrigin}\` yourself to see the full output.`,
  })
  expect(registryFailed).toEqual({
    status: 'failed',
    method: 'npm',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: 'The npm registry returned 503 for pandabrew.',
    hint: 'Check the network connection and try again.',
  })
})

test('does not overwrite a newer standalone binary installed concurrently while downloading an older release', async () => {
  // Arrange
  const dir = await tempDir('binary-concurrent-downgrade')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const newerBinaryContent = '#!/bin/sh\necho "0.3.0"\n'
  const v020 = makeGzippedBinary('0.2.0')
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-02T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: v020.gzipped.length,
                browser_download_url: `${origin}/downloads/panda-darwin-arm64.gz`,
                digest: `sha256:${v020.sha256}`,
              },
            ],
          },
        ]),
      )
      return
    }
    if (request.url === '/downloads/panda-darwin-arm64.gz') {
      void writeFile(binaryPath, newerBinaryContent, { mode: 0o755 }).then(() => {
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(v020.gzipped.length),
        })
        response.end(v020.gzipped)
      })
      return
    }
    response.writeHead(404).end()
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
  })

  // Assert
  expect(outcome).toEqual({ status: 'current', method: 'binary', version: '0.3.0' })
  expect(await readFile(binaryPath, 'utf8')).toBe(newerBinaryContent)
  expect(await readdir(dir)).toEqual(['panda'])
})

test('recovers from a stale update lock left behind by a dead process', async () => {
  // Arrange
  const dir = await tempDir('binary-stale-lock')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const lockPath = path.join(dir, '.panda.panda-update-lock')
  await writeFile(lockPath, JSON.stringify({ pid: 999_999, createdAt: Date.now() }))
  const nextBinary = makeGzippedBinary('0.2.0')
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-02T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: nextBinary.gzipped.length,
                browser_download_url: `${origin}/downloads/panda-darwin-arm64.gz`,
                digest: `sha256:${nextBinary.sha256}`,
              },
            ],
          },
        ]),
      )
      return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.end(nextBinary.gzipped)
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'updated',
    method: 'binary',
    previous: '0.1.1',
    version: '0.2.0',
    target: binaryPath,
  })
  expect(await readFile(binaryPath, 'utf8')).toBe(nextBinary.script)
  expect(await readdir(dir)).toEqual(['panda'])
})

test('aborts an oversized compressed binary download and leaves the original binary untouched', async () => {
  // Arrange
  const dir = await tempDir('binary-oversized-download')
  const originalContent = '#!/bin/sh\necho "0.1.1"\n'
  const binaryPath = await makeBin(dir, 'panda', originalContent)
  const nextBinary = makeGzippedBinary('0.2.0')
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-02T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                // Omit declared size so the stream limiter catches the oversized body in flight.
                size: 0,
                browser_download_url: `${origin}/downloads/panda-darwin-arm64.gz`,
                digest: `sha256:${nextBinary.sha256}`,
              },
            ],
          },
        ]),
      )
      return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.end(nextBinary.gzipped)
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
    maxCompressedBytes: 16,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'GITHUB_ERROR',
    message: 'Download of panda-darwin-arm64.gz exceeded its size limit.',
    hint: undefined,
  })
  expect(await readFile(binaryPath, 'utf8')).toBe(originalContent)
  expect(await readdir(dir)).toEqual(['panda'])
})

test('aborts an oversized decompressed binary during unpack and cleans up temporary files', async () => {
  // Arrange
  const dir = await tempDir('binary-oversized-unpack')
  const originalContent = '#!/bin/sh\necho "0.1.1"\n'
  const binaryPath = await makeBin(dir, 'panda', originalContent)
  const paddedScript = `#!/bin/sh\necho "0.2.0"\n# ${'a'.repeat(4096)}\n`
  const gzipped = gzipSync(Buffer.from(paddedScript, 'utf8'))
  const sha256 = createHash('sha256').update(gzipped).digest('hex')
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-02T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: gzipped.length,
                browser_download_url: `${origin}/downloads/panda-darwin-arm64.gz`,
                digest: `sha256:${sha256}`,
              },
            ],
          },
        ]),
      )
      return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.end(gzipped)
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
    maxCompressedBytes: 1024,
    maxDecompressedBytes: 512,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: 'Unpacked panda-darwin-arm64.gz exceeded the size limit.',
    hint: undefined,
  })
  expect(await readFile(binaryPath, 'utf8')).toBe(originalContent)
  expect(await readdir(dir)).toEqual(['panda'])
})

test('rejects an oversized SHA256SUMS asset before reading unbounded memory', async () => {
  // Arrange
  const dir = await tempDir('binary-oversized-sums')
  const originalContent = '#!/bin/sh\necho "0.1.1"\n'
  const binaryPath = await makeBin(dir, 'panda', originalContent)
  const hugeSums = Buffer.alloc(1024 * 1024 + 64, 'a')
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-02T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: 100,
                browser_download_url: `${origin}/downloads/panda-darwin-arm64.gz`,
              },
              {
                name: 'SHA256SUMS',
                size: 0,
                browser_download_url: `${origin}/downloads/SHA256SUMS`,
              },
            ],
          },
        ]),
      )
      return
    }
    if (request.url === '/downloads/SHA256SUMS') {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end(hugeSums)
      return
    }
    response.writeHead(404).end()
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'GITHUB_ERROR',
    message: 'SHA256SUMS exceeded its size limit.',
    hint: undefined,
  })
  expect(await readFile(binaryPath, 'utf8')).toBe(originalContent)
  expect(await readdir(dir)).toEqual(['panda'])
})

test('stops pagination when the GitHub releases endpoint returns more than the page limit', async () => {
  // Arrange
  const dir = await tempDir('binary-page-cap')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  let pageCount = 0
  const origin = await startServer((_request, response) => {
    pageCount++
    response.writeHead(200, {
      'content-type': 'application/json',
      link: `<${origin}/repos/laststance/pandabrew/releases?per_page=100&page=${pageCount + 1}>; rel="next"`,
    })
    response.end(JSON.stringify([]))
  })

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'GITHUB_ERROR',
    message: 'GitHub returned too many release pages.',
    hint: undefined,
  })
  expect(pageCount).toBe(20)
})

test('skips self-update when disabled via PANDABREW_NO_SELF_UPDATE or running from a local install', async () => {
  // Arrange
  const envCases = [
    { env: { PANDABREW_NO_SELF_UPDATE: '1' }, disabled: true },
    { env: { PANDABREW_NO_SELF_UPDATE: 'true' }, disabled: true },
    { env: { PANDABREW_NO_SELF_UPDATE: '0' }, disabled: false },
    { env: { PANDABREW_NO_SELF_UPDATE: 'FALSE' }, disabled: false },
    { env: { PANDABREW_NO_SELF_UPDATE: '' }, disabled: false },
    { env: {}, disabled: false },
  ]

  // Act
  const disabledFlags = envCases.map((entry) => isSelfUpdateDisabled(entry.env))
  const byEnv = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'npm',
      packageName: 'pandabrew',
      packageJsonPath: '/opt/homebrew/lib/node_modules/pandabrew/package.json',
    },
    reporter: silentReporter,
    env: { PANDABREW_NO_SELF_UPDATE: '1' },
  })
  const byLocal = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'local', reason: 'running from a local build' },
    reporter: silentReporter,
    env: {},
  })

  // Assert
  expect(disabledFlags).toEqual(envCases.map((entry) => entry.disabled))
  expect(byEnv).toEqual({
    status: 'skipped',
    version: '0.1.1',
    reason: 'disabled by PANDABREW_NO_SELF_UPDATE',
  })
  expect(byLocal).toEqual({
    status: 'skipped',
    version: '0.1.1',
    reason: 'running from a local build',
  })
})

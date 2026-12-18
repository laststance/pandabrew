import { createHash } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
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
  let outcome: Awaited<ReturnType<typeof updateSelf>>
  try {
    outcome = await updateSelf({
      currentVersion: '0.1.1',
      install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
      reporter: silentReporter,
      releaseApiUrl: origin,
    })
  } finally {
    await chmod(readonlyDir, 0o755)
  }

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

test('returns current without running the package manager install when npm latest is not newer', async () => {
  // Arrange
  const dir = await tempDir('pm-current')
  const globalRoot = path.join(dir, 'lib', 'node_modules')
  const packageDir = path.join(globalRoot, 'pandabrew')
  await mkdir(packageDir, { recursive: true })
  const packageJsonPath = path.join(packageDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const origin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: '0.1.1' } }))
  })
  const calls: string[] = []
  const runExec = async (command: string, args: string[]): Promise<ExecResult> => {
    calls.push(`${command} ${args.join(' ')}`)
    if (args[0] === 'root' && args[1] === '-g') {
      return { code: 0, stdout: `${globalRoot}\n`, stderr: '' }
    }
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
  expect(calls).toEqual(['npm root -g'])
})

test('runs the exact global install command with --registry for custom registries and verifies package.json', async () => {
  // Arrange
  const dir = await tempDir('pm-custom-registry')
  const npmRoot = path.join(dir, 'npm', 'lib', 'node_modules')
  const npmPackageDir = path.join(npmRoot, 'pandabrew')
  const npmManifest = path.join(npmPackageDir, 'package.json')

  const pnpmRoot = path.join(dir, 'pnpm', 'global', '5', 'node_modules')
  const pnpmStorePackageDir = path.join(
    dir,
    'pnpm',
    'global',
    '5',
    '.pnpm',
    'pandabrew@0.1.1',
    'node_modules',
    'pandabrew',
  )
  const pnpmLinkDir = path.join(pnpmRoot, 'pandabrew')
  const pnpmManifest = path.join(pnpmLinkDir, 'package.json')

  const bunInstallDir = path.join(dir, 'bun')
  const bunPackageDir = path.join(bunInstallDir, 'install', 'global', 'node_modules', 'pandabrew')
  const bunManifest = path.join(bunPackageDir, 'package.json')

  await Promise.all([
    mkdir(npmPackageDir, { recursive: true }),
    mkdir(pnpmRoot, { recursive: true }),
    mkdir(pnpmStorePackageDir, { recursive: true }),
    mkdir(bunPackageDir, { recursive: true }),
  ])
  await symlink(pnpmStorePackageDir, pnpmLinkDir)
  await Promise.all([
    writeFile(npmManifest, JSON.stringify({ name: 'pandabrew', version: '0.1.1' })),
    writeFile(
      path.join(pnpmStorePackageDir, 'package.json'),
      JSON.stringify({ name: 'pandabrew', version: '0.1.1' }),
    ),
    writeFile(bunManifest, JSON.stringify({ name: 'pandabrew', version: '0.1.1' })),
  ])
  const origin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: '0.2.0' } }))
  })
  const installCalls: { command: string; args: string[] }[] = []
  const rootsByCommand: Record<string, string> = {
    npm: npmRoot,
    pnpm: pnpmRoot,
  }
  const manifestsByCommand: Record<string, string> = {
    npm: npmManifest,
    pnpm: pnpmManifest,
    bun: bunManifest,
  }
  const runExec = async (command: string, args: string[]): Promise<ExecResult> => {
    if (args[0] === 'root' && args[1] === '-g') {
      return { code: 0, stdout: `${rootsByCommand[command] ?? ''}\n`, stderr: '' }
    }
    installCalls.push({ command, args })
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
    locksDir: path.join(dir, 'locks'),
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
    locksDir: path.join(dir, 'locks'),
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
    locksDir: path.join(dir, 'locks'),
    env: { BUN_INSTALL: bunInstallDir },
    runExec,
  })

  // Assert
  expect(installCalls).toEqual([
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

test('always passes --registry when updating from the default npm registry', async () => {
  // Arrange
  const dir = await tempDir('pm-default-registry')
  const globalRoot = path.join(dir, 'lib', 'node_modules')
  const packageDir = path.join(globalRoot, 'pandabrew')
  await mkdir(packageDir, { recursive: true })
  const packageJsonPath = path.join(packageDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const installCalls: { command: string; args: string[] }[] = []
  const runExec = async (command: string, args: string[]): Promise<ExecResult> => {
    if (args[0] === 'root' && args[1] === '-g') {
      return { code: 0, stdout: `${globalRoot}\n`, stderr: '' }
    }
    if (args[0] === 'config' && args[1] === 'get' && args[2] === 'registry') {
      return { code: 0, stdout: 'https://registry.npmjs.org/\n', stderr: '' }
    }
    installCalls.push({ command, args })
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
      locksDir: path.join(dir, 'locks'),
      runExec,
    })
  } finally {
    globalThis.fetch = originalFetch
  }

  // Assert
  expect(requestedUrls).toEqual(['https://registry.npmjs.org/pandabrew'])
  expect(installCalls).toEqual([
    {
      command: 'npm',
      args: ['install', '--global', 'pandabrew@0.2.0', '--registry=https://registry.npmjs.org'],
    },
  ])
  expect(outcome).toEqual({
    status: 'updated',
    method: 'npm',
    previous: '0.1.1',
    version: '0.2.0',
    target: 'npm install --global pandabrew@0.2.0 --registry=https://registry.npmjs.org',
  })
})

test('uses npm or pnpm config get registry for both metadata lookup and install when no env override is set', async () => {
  // Arrange
  const dir = await tempDir('pm-config-registry')
  const globalRoot = path.join(dir, 'pnpm', 'global', '5', 'node_modules')
  const packageDir = path.join(globalRoot, 'pandabrew')
  await mkdir(packageDir, { recursive: true })
  const packageJsonPath = path.join(packageDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  let lookupCalls = 0
  const origin = await startServer((_request, response) => {
    lookupCalls++
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: '0.2.0' } }))
  })
  const installCalls: { command: string; args: string[] }[] = []
  const runExec = async (command: string, args: string[]): Promise<ExecResult> => {
    if (args[0] === 'root' && args[1] === '-g') {
      return { code: 0, stdout: `${globalRoot}\n`, stderr: '' }
    }
    if (args[0] === 'config' && args[1] === 'get' && args[2] === 'registry') {
      return { code: 0, stdout: `${origin}/\n`, stderr: '' }
    }
    installCalls.push({ command, args })
    await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.2.0' }))
    return { code: 0, stdout: '', stderr: '' }
  }

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'pnpm',
      packageName: 'pandabrew',
      packageJsonPath,
    },
    reporter: silentReporter,
    locksDir: path.join(dir, 'locks'),
    runExec,
  })

  // Assert
  expect(lookupCalls).toBe(1)
  expect(installCalls).toEqual([
    { command: 'pnpm', args: ['add', '--global', 'pandabrew@0.2.0', `--registry=${origin}`] },
  ])
  expect(outcome).toEqual({
    status: 'updated',
    method: 'pnpm',
    previous: '0.1.1',
    version: '0.2.0',
    target: `pnpm add --global pandabrew@0.2.0 --registry=${origin}`,
  })
})

test('fails with SYSTEM_ERROR when the package manager exits zero without updating this installation', async () => {
  // Arrange
  const dir = await tempDir('pm-unverified')
  const staleRoot = path.join(dir, 'stale', 'lib', 'node_modules')
  const stalePackageDir = path.join(staleRoot, 'pandabrew')
  const staleManifest = path.join(stalePackageDir, 'package.json')
  const missingRoot = path.join(dir, 'missing', 'lib', 'node_modules')
  const missingPackageDir = path.join(missingRoot, 'pandabrew')
  const missingManifest = path.join(missingPackageDir, 'package.json')
  await Promise.all([
    mkdir(stalePackageDir, { recursive: true }),
    mkdir(missingPackageDir, { recursive: true }),
  ])
  await writeFile(staleManifest, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  await writeFile(missingManifest, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const origin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: '0.2.0' } }))
  })
  const makeNoopExec =
    (root: string, removeManifest?: string) =>
    async (_command: string, args: string[]): Promise<ExecResult> => {
      if (args[0] === 'root' && args[1] === '-g') {
        return { code: 0, stdout: `${root}\n`, stderr: '' }
      }
      if (removeManifest !== undefined) {
        await rm(removeManifest, { force: true })
      }
      return { code: 0, stdout: '', stderr: '' }
    }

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
    locksDir: path.join(dir, 'locks'),
    runExec: makeNoopExec(staleRoot),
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
    locksDir: path.join(dir, 'locks'),
    runExec: makeNoopExec(missingRoot, missingManifest),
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
  const globalRoot = path.join(dir, 'lib', 'node_modules')
  const packageDir = path.join(globalRoot, 'pandabrew')
  await mkdir(packageDir, { recursive: true })
  const packageJsonPath = path.join(packageDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const emptyOrigin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({}))
  })
  const invalidTagOrigin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: 'unknown' } }))
  })
  const rootExec = async (): Promise<ExecResult> => ({
    code: 0,
    stdout: `${globalRoot}\n`,
    stderr: '',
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
    runExec: rootExec,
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
    runExec: rootExec,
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
  const globalRoot = path.join(dir, 'lib', 'node_modules')
  const packageDir = path.join(globalRoot, 'pandabrew')
  await mkdir(packageDir, { recursive: true })
  const packageJsonPath = path.join(packageDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const okOrigin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: '0.2.0' } }))
  })
  const failingOrigin = await startServer((_request, response) => {
    response.writeHead(503).end('unavailable')
  })
  const failingExec = async (_command: string, args: string[]): Promise<ExecResult> => {
    if (args[0] === 'root' && args[1] === '-g') {
      return { code: 0, stdout: `${globalRoot}\n`, stderr: '' }
    }
    return {
      code: 1,
      stdout: '',
      stderr: 'EACCES: permission denied\n',
    }
  }
  const rootOnlyExec = async (): Promise<ExecResult> => ({
    code: 0,
    stdout: `${globalRoot}\n`,
    stderr: '',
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
    locksDir: path.join(dir, 'locks'),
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
    runExec: rootOnlyExec,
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
  expect(outcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'CONFLICT',
    message: `${binaryPath} changed while Pandabrew was downloading.`,
    hint: 'Run `panda upgrade` again to verify and update the current binary.',
  })
  expect(await readFile(binaryPath, 'utf8')).toBe(newerBinaryContent)
  expect(await readdir(dir)).toEqual(['panda'])
})

test('recovers from a stale update lock left behind by a dead process', async () => {
  // Arrange
  const dir = await tempDir('binary-stale-lock')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const lockPath = path.join(dir, '.panda.panda-update-lock')
  await writeFile(
    lockPath,
    JSON.stringify({ pid: 999_999, token: 'dead-owner', createdAt: Date.now() }),
  )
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

test('fails with SYSTEM_ERROR and leaves the destination untouched when the on-disk binary cannot be verified before rename', async () => {
  // Arrange
  const failingDir = await tempDir('binary-unverified-exit')
  const failingOriginal = '#!/bin/sh\nexit 1\n'
  const failingBinary = await makeBin(failingDir, 'panda', failingOriginal)
  const garbageDir = await tempDir('binary-unverified-output')
  const garbageOriginal = '#!/bin/sh\necho "not-a-semver"\n'
  const garbageBinary = await makeBin(garbageDir, 'panda', garbageOriginal)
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
  const failingOutcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: failingBinary },
    reporter: silentReporter,
    releaseApiUrl: origin,
  })
  const garbageOutcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: garbageBinary },
    reporter: silentReporter,
    releaseApiUrl: origin,
  })

  // Assert
  expect(failingOutcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: `Could not verify the current binary at ${failingBinary} before replacing it.`,
    hint: 'Check that the file is Pandabrew and run `panda upgrade` again.',
  })
  expect(garbageOutcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: `Could not verify the current binary at ${garbageBinary} before replacing it.`,
    hint: 'Check that the file is Pandabrew and run `panda upgrade` again.',
  })
  expect(await readFile(failingBinary, 'utf8')).toBe(failingOriginal)
  expect(await readFile(garbageBinary, 'utf8')).toBe(garbageOriginal)
  expect(await readdir(failingDir)).toEqual(['panda'])
  expect(await readdir(garbageDir)).toEqual(['panda'])
})

test('skips package-manager updates with zero install calls for project-local lib/node_modules or a mismatched global root', async () => {
  // Arrange
  const dir = await tempDir('pm-root-mismatch')
  const projectPkgDir = path.join(dir, 'project', 'lib', 'node_modules', 'pandabrew')
  const homebrewPkgDir = path.join(dir, 'homebrew', 'lib', 'node_modules', 'pandabrew')
  const nvmGlobalRoot = path.join(dir, 'nvm', 'lib', 'node_modules')
  const otherBunPkgDir = path.join(
    dir,
    'other-bun',
    'install',
    'global',
    'node_modules',
    'pandabrew',
  )
  const activeBunInstall = path.join(dir, 'active-bun')
  const activeBunRoot = path.join(activeBunInstall, 'install', 'global', 'node_modules')
  await Promise.all([
    mkdir(projectPkgDir, { recursive: true }),
    mkdir(homebrewPkgDir, { recursive: true }),
    mkdir(nvmGlobalRoot, { recursive: true }),
    mkdir(otherBunPkgDir, { recursive: true }),
    mkdir(activeBunRoot, { recursive: true }),
  ])
  const projectManifest = path.join(projectPkgDir, 'package.json')
  const homebrewManifest = path.join(homebrewPkgDir, 'package.json')
  const otherBunManifest = path.join(otherBunPkgDir, 'package.json')
  await Promise.all([
    writeFile(projectManifest, JSON.stringify({ name: 'pandabrew', version: '0.1.1' })),
    writeFile(homebrewManifest, JSON.stringify({ name: 'pandabrew', version: '0.1.1' })),
    writeFile(otherBunManifest, JSON.stringify({ name: 'pandabrew', version: '0.1.1' })),
  ])
  let registryCalls = 0
  const origin = await startServer((_request, response) => {
    registryCalls++
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: '0.2.0' } }))
  })
  const installCalls: string[] = []
  const runExec = async (command: string, args: string[]): Promise<ExecResult> => {
    if (args[0] === 'root' && args[1] === '-g') {
      return { code: 0, stdout: `${nvmGlobalRoot}\n`, stderr: '' }
    }
    installCalls.push(`${command} ${args.join(' ')}`)
    return { code: 0, stdout: '', stderr: '' }
  }

  // Act
  const projectLocal = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'npm',
      packageName: 'pandabrew',
      packageJsonPath: projectManifest,
    },
    reporter: silentReporter,
    npmRegistryUrl: origin,
    runExec,
  })
  const mismatchedPrefix = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'npm',
      packageName: 'pandabrew',
      packageJsonPath: homebrewManifest,
    },
    reporter: silentReporter,
    npmRegistryUrl: origin,
    runExec,
  })
  const mismatchedBun = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'bun',
      packageName: 'pandabrew',
      packageJsonPath: otherBunManifest,
    },
    reporter: silentReporter,
    npmRegistryUrl: origin,
    env: { BUN_INSTALL: activeBunInstall },
    runExec,
  })

  // Assert
  expect(projectLocal).toEqual({
    status: 'skipped',
    version: '0.1.1',
    reason: `not installed in the active npm global folder (${nvmGlobalRoot})`,
  })
  expect(mismatchedPrefix).toEqual({
    status: 'skipped',
    version: '0.1.1',
    reason: `not installed in the active npm global folder (${nvmGlobalRoot})`,
  })
  expect(mismatchedBun).toEqual({
    status: 'skipped',
    version: '0.1.1',
    reason: `not installed in the active bun global folder (${activeBunRoot})`,
  })
  expect(installCalls).toEqual([])
  expect(registryCalls).toBe(0)
})

test('returns current without running install when a concurrent package-manager update already bumped package.json', async () => {
  // Arrange
  const dir = await tempDir('pm-concurrent')
  const globalRoot = path.join(dir, 'lib', 'node_modules')
  const packageDir = path.join(globalRoot, 'pandabrew')
  await mkdir(packageDir, { recursive: true })
  const packageJsonPath = path.join(packageDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const origin = await startServer((_request, response) => {
    // Simulate a competing updater completing 0.3.0 before this 0.2.0 run enters the lock.
    void writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.3.0' })).then(
      () => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ 'dist-tags': { latest: '0.2.0' } }))
      },
    )
  })
  const installCalls: string[] = []
  const runExec = async (command: string, args: string[]): Promise<ExecResult> => {
    if (args[0] === 'root' && args[1] === '-g') {
      return { code: 0, stdout: `${globalRoot}\n`, stderr: '' }
    }
    installCalls.push(`${command} ${args.join(' ')}`)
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
    locksDir: path.join(dir, 'locks'),
    runExec,
  })

  // Assert
  expect(outcome).toEqual({ status: 'current', method: 'npm', version: '0.3.0' })
  expect(installCalls).toEqual([])
  expect(JSON.parse(await readFile(packageJsonPath, 'utf8'))).toEqual({
    name: 'pandabrew',
    version: '0.3.0',
  })
})

test('rejects remote non-HTTPS URLs for releaseApiUrl, downloads, SHA256SUMS, and npmRegistryUrl before fetching', async () => {
  // Arrange
  const dir = await tempDir('https-enforcement')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const globalRoot = path.join(dir, 'lib', 'node_modules')
  const packageDir = path.join(globalRoot, 'pandabrew')
  await mkdir(packageDir, { recursive: true })
  const packageJsonPath = path.join(packageDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const rootExec = async (): Promise<ExecResult> => ({
    code: 0,
    stdout: `${globalRoot}\n`,
    stderr: '',
  })

  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls++
    throw new Error('fetch should not be called for remote http URLs')
  }) as typeof fetch

  // Act
  let badReleaseApi: Awaited<ReturnType<typeof updateSelf>>
  let badNpmRegistry: Awaited<ReturnType<typeof updateSelf>>
  try {
    badReleaseApi = await updateSelf({
      currentVersion: '0.1.1',
      install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
      reporter: silentReporter,
      releaseApiUrl: 'http://evil.example',
    })
    badNpmRegistry = await updateSelf({
      currentVersion: '0.1.1',
      install: {
        kind: 'package-manager',
        manager: 'npm',
        packageName: 'pandabrew',
        packageJsonPath,
      },
      reporter: silentReporter,
      npmRegistryUrl: 'http://evil.example',
      runExec: rootExec,
    })
  } finally {
    globalThis.fetch = originalFetch
  }

  const badAssetServer = await startServer((_request, response) => {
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
              browser_download_url: 'http://evil.example/panda-darwin-arm64.gz',
              digest: `sha256:${'a'.repeat(64)}`,
            },
          ],
        },
      ]),
    )
  })
  const badSumsServer = await startServer((_request, response) => {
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
              browser_download_url: 'https://objects.example/panda-darwin-arm64.gz',
            },
            {
              name: 'SHA256SUMS',
              size: 100,
              browser_download_url: 'http://evil.example/SHA256SUMS',
            },
          ],
        },
      ]),
    )
  })
  const badAsset = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: badAssetServer,
  })
  const badSums = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: badSumsServer,
  })

  // Assert
  expect(fetchCalls).toBe(0)
  expect(badReleaseApi).toMatchObject({
    status: 'failed',
    method: 'binary',
    code: 'GITHUB_ERROR',
    message: 'Release API URL must use HTTPS (got http:).',
  })
  expect(badNpmRegistry).toMatchObject({
    status: 'failed',
    method: 'npm',
    code: 'SYSTEM_ERROR',
    message: 'The npm registry URL must use HTTPS (got http:).',
  })
  expect(badAsset).toMatchObject({
    status: 'failed',
    method: 'binary',
    code: 'GITHUB_ERROR',
    message: 'Download URL for panda-darwin-arm64.gz must use HTTPS (got http:).',
  })
  expect(badSums).toMatchObject({
    status: 'failed',
    method: 'binary',
    code: 'GITHUB_ERROR',
    message: 'SHA256SUMS download URL must use HTTPS (got http:).',
  })
})

test('never treats an update lock owned by a live PID as stale even when older than 10 minutes', async () => {
  // Arrange
  const dir = await tempDir('binary-live-lock')
  const originalContent = '#!/bin/sh\necho "0.1.1"\n'
  const binaryPath = await makeBin(dir, 'panda', originalContent)
  const lockPath = path.join(dir, '.panda.panda-update-lock')
  const fifteenMinutesAgo = Date.now() - 15 * 60 * 1000
  // Keep createdAt after system boot on freshly booted CI VMs so reboot-expiry does not reclaim this live lock.
  const postBootTimestamp = Math.max(fifteenMinutesAgo, Date.now() - Math.floor(os.uptime() * 1000))
  const lockPayload = JSON.stringify({
    pid: process.pid,
    token: 'live-owner-token',
    createdAt: postBootTimestamp,
  })
  await writeFile(lockPath, lockPayload)
  const oldDate = new Date(fifteenMinutesAgo)
  await utimes(lockPath, oldDate, oldDate)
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
    lockWaitTimeoutMs: 150,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: `Timed out waiting for another Pandabrew update writing ${binaryPath}.`,
    hint: `Wait a moment and run \`panda upgrade\` again, or remove ${lockPath} if no update is running.`,
  })
  expect(await readFile(lockPath, 'utf8')).toBe(lockPayload)
  expect(await readFile(binaryPath, 'utf8')).toBe(originalContent)
})

test('serializes concurrent stale-lock recovery without deleting a fresh lock or downgrading', async () => {
  // Arrange
  const dir = await tempDir('binary-concurrent-reclaim')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const lockPath = path.join(dir, '.panda.panda-update-lock')
  await writeFile(
    lockPath,
    JSON.stringify({ pid: 999_999, token: 'dead-owner', createdAt: Date.now() }),
  )
  const v020 = makeGzippedBinary('0.2.0')
  const v030 = makeGzippedBinary('0.3.0')
  const origin020 = await startServer((request, response) => {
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
                browser_download_url: `${origin020}/downloads/panda.gz`,
                digest: `sha256:${v020.sha256}`,
              },
            ],
          },
        ]),
      )
      return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.end(v020.gzipped)
  })
  const origin030 = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.3.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-03T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: v030.gzipped.length,
                browser_download_url: `${origin030}/downloads/panda.gz`,
                digest: `sha256:${v030.sha256}`,
              },
            ],
          },
        ]),
      )
      return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.end(v030.gzipped)
  })

  // Act
  const [first, second] = await Promise.all([
    updateSelf({
      currentVersion: '0.1.1',
      install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
      reporter: silentReporter,
      releaseApiUrl: origin020,
    }),
    updateSelf({
      currentVersion: '0.1.1',
      install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
      reporter: silentReporter,
      releaseApiUrl: origin030,
    }),
  ])

  // Assert
  if (second.status === 'updated') {
    expect(first).toMatchObject({ status: 'failed', code: 'CONFLICT' })
    expect(second).toMatchObject({ version: '0.3.0' })
    expect(await readFile(binaryPath, 'utf8')).toBe(v030.script)
  } else {
    expect(first).toMatchObject({ status: 'updated', version: '0.2.0' })
    expect(second).toMatchObject({ status: 'failed', code: 'CONFLICT' })
    expect(await readFile(binaryPath, 'utf8')).toBe(v020.script)
  }
  expect(await readdir(dir)).toEqual(['panda'])
})

test('aborts commit and preserves the update lock if another owner replaced its token', async () => {
  // Arrange
  const dir = await tempDir('binary-foreign-lock-token')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const lockPath = path.join(dir, '.panda.panda-update-lock')
  const foreignPayload = JSON.stringify({
    pid: process.pid,
    token: 'foreign-owner-token',
    createdAt: Date.now(),
  })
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
                browser_download_url: `${origin}/downloads/panda.gz`,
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
  const runExec = async (command: string): Promise<ExecResult> => {
    if (command === binaryPath) {
      // Simulate another owner taking over lockPath before this updater commits and releases it.
      await writeFile(lockPath, foreignPayload)
      return { code: 0, stdout: '0.1.1\n', stderr: '' }
    }
    return { code: 0, stdout: '0.2.0\n', stderr: '' }
  }

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
    runExec,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: `Lost update lock for ${binaryPath} before committing.`,
    hint: 'Run `panda upgrade` again.',
  })
  expect(await readFile(binaryPath, 'utf8')).toBe('#!/bin/sh\necho "0.1.1"\n')
  expect(await readFile(lockPath, 'utf8')).toBe(foreignPayload)
})

test('rejects oversized GitHub release metadata and npm registry metadata before buffering unbounded JSON', async () => {
  // Arrange
  const dir = await tempDir('oversized-metadata')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const globalRoot = path.join(dir, 'lib', 'node_modules')
  const packageDir = path.join(globalRoot, 'pandabrew')
  await mkdir(packageDir, { recursive: true })
  const packageJsonPath = path.join(packageDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const oversizedBody = JSON.stringify({ padding: 'x'.repeat(256) })
  const origin = await startServer((_request, response) => {
    // Omit content-length so the streaming reader limit catches the oversized response.
    response.writeHead(200, { 'content-type': 'application/json' })
    response.write(oversizedBody.slice(0, 40))
    response.end(oversizedBody.slice(40))
  })
  const rootExec = async (): Promise<ExecResult> => ({
    code: 0,
    stdout: `${globalRoot}\n`,
    stderr: '',
  })

  // Act
  const githubOutcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
    maxMetadataBytes: 64,
  })
  const npmOutcome = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'npm',
      packageName: 'pandabrew',
      packageJsonPath,
    },
    reporter: silentReporter,
    npmRegistryUrl: origin,
    maxMetadataBytes: 64,
    runExec: rootExec,
  })

  // Assert
  expect(githubOutcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'GITHUB_ERROR',
    message: 'GitHub release metadata exceeded its size limit.',
    hint: undefined,
  })
  expect(npmOutcome).toEqual({
    status: 'failed',
    method: 'npm',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: 'The npm registry metadata for pandabrew exceeded its size limit.',
    hint: undefined,
  })
})

test('reclaims only generated self-update temp files older than 24 hours while preserving recent and unrelated files', async () => {
  // Arrange
  const dir = await tempDir('binary-stale-temps')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const oldDownload = path.join(dir, '.panda.panda-dl-12345-aabbccddeeff')
  const oldStaged = path.join(dir, '.panda.panda-new-12345-0a1b2c3d4e5f')
  const unrelatedBackup = path.join(dir, '.panda.panda-new-backup')
  const activeDownload = path.join(dir, '.panda.panda-dl-67890-a1b2c3d4e5f6')
  const activeStaged = path.join(dir, '.panda.panda-new-67890-ffeeddccbbaa')
  await Promise.all([
    writeFile(oldDownload, 'stale dl'),
    writeFile(oldStaged, 'stale new'),
    writeFile(unrelatedBackup, 'user backup'),
    writeFile(activeDownload, 'active dl'),
    writeFile(activeStaged, 'active new'),
  ])
  const staleDate = new Date(Date.now() - 25 * 60 * 60 * 1000)
  await Promise.all([
    utimes(oldDownload, staleDate, staleDate),
    utimes(oldStaged, staleDate, staleDate),
    utimes(unrelatedBackup, staleDate, staleDate),
  ])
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
                browser_download_url: `${origin}/downloads/panda.gz`,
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
  expect((await readdir(dir)).sort()).toEqual([
    '.panda.panda-dl-67890-a1b2c3d4e5f6',
    '.panda.panda-new-67890-ffeeddccbbaa',
    '.panda.panda-new-backup',
    'panda',
  ])
})

test('excludes Registry-managed Bin executables from standalone self-update and recognizes custom BUN_INSTALL roots', async () => {
  // Arrange
  const root = await tempDir('detect-managed-and-bun')
  const packagesDir = path.join(root, 'packages')
  const managedBinDir = path.join(packagesDir, 'panda', '0.1.1', 'bin')
  await mkdir(managedBinDir, { recursive: true })
  const managedBin = await makeBin(managedBinDir, 'panda', '#!/bin/sh\necho 0.1.1\n')
  const bunInstall = path.join(root, 'custom-bun')
  const bunDist = path.join(bunInstall, 'install', 'global', 'node_modules', 'pandabrew', 'dist')
  await mkdir(bunDist, { recursive: true })
  const bunEntry = path.join(bunDist, 'bin.mjs')
  await writeFile(bunEntry, '// entry\n')

  // Act
  const managed = detectInstallation({
    binaryTarget: 'darwin-arm64',
    execPath: managedBin,
    entryPath: undefined,
    packagesDir,
    env: {},
  })
  const customBun = detectInstallation({
    binaryTarget: undefined,
    execPath: process.execPath,
    entryPath: bunEntry,
    env: { BUN_INSTALL: bunInstall },
  })

  // Assert
  expect(managed).toEqual({ kind: 'local', reason: 'managed by a Package Receipt' })
  expect(customBun).toEqual({
    kind: 'package-manager',
    manager: 'bun',
    packageName: 'pandabrew',
    packageJsonPath: path.join(
      bunInstall,
      'install',
      'global',
      'node_modules',
      'pandabrew',
      'package.json',
    ),
  })
})

test('refuses to replace a binary whose file identity changed to another executable while downloading', async () => {
  // Arrange
  const dir = await tempDir('binary-identity-changed')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const replacementPath = await makeBin(dir, 'other', '#!/bin/sh\necho "0.1.5"\n')
  const nextBinary = makeGzippedBinary('0.3.0')
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify([
          {
            tag_name: 'v0.3.0',
            draft: false,
            prerelease: false,
            published_at: '2026-01-02T00:00:00Z',
            assets: [
              {
                name: 'panda-darwin-arm64.gz',
                size: nextBinary.gzipped.length,
                browser_download_url: `${origin}/downloads/panda.gz`,
                digest: `sha256:${nextBinary.sha256}`,
              },
            ],
          },
        ]),
      )
      return
    }
    void rename(replacementPath, binaryPath).then(() => {
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      response.end(nextBinary.gzipped)
    })
  })

  const invokedCommands: string[] = []
  const runExec = async (command: string): Promise<ExecResult> => {
    invokedCommands.push(command)
    return { code: 0, stdout: '0.3.0\n', stderr: '' }
  }

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
    runExec,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'CONFLICT',
    message: `${binaryPath} changed while Pandabrew was downloading.`,
    hint: 'Run `panda upgrade` again to verify and update the current binary.',
  })
  // Never execute a destination binary whose file identity changed after download started.
  expect(invokedCommands).not.toContain(binaryPath)
  expect(await readFile(binaryPath, 'utf8')).toBe('#!/bin/sh\necho "0.1.5"\n')
})

test('aborts package-manager update when package.json is removed before acquiring the lock', async () => {
  // Arrange
  const root = await tempDir('pm-missing-manifest')
  const globalRoot = path.join(root, 'lib', 'node_modules')
  const pkgDir = path.join(globalRoot, 'pandabrew')
  await mkdir(pkgDir, { recursive: true })
  const packageJsonPath = path.join(pkgDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const origin = await startServer((_request, response) => {
    void rm(packageJsonPath, { force: true }).then(() => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ 'dist-tags': { latest: '0.2.0' } }))
    })
  })
  const calls: string[] = []
  const runExec = async (command: string, args: string[]): Promise<ExecResult> => {
    calls.push(`${command} ${args.join(' ')}`)
    if (args[0] === 'root' && args[1] === '-g') {
      return { code: 0, stdout: `${globalRoot}\n`, stderr: '' }
    }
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
    locksDir: path.join(root, 'locks'),
    runExec,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'failed',
    method: 'npm',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: `Could not verify the installed Pandabrew version at ${packageJsonPath}.`,
    hint: 'Check your global Pandabrew installation and try again.',
  })
  expect(calls).toEqual(['npm root -g'])
})

test('falls back to npm view when an authenticated npm mirror rejects unauthenticated metadata fetch', async () => {
  // Arrange
  const root = await tempDir('pm-auth-mirror')
  const globalRoot = path.join(root, 'lib', 'node_modules')
  const pkgDir = path.join(globalRoot, 'pandabrew')
  await mkdir(pkgDir, { recursive: true })
  const packageJsonPath = path.join(pkgDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const origin = await startServer((_request, response) => {
    response.writeHead(401).end('unauthorized')
  })
  const calls: string[] = []
  const runExec = async (command: string, args: string[]): Promise<ExecResult> => {
    calls.push(`${command} ${args.join(' ')}`)
    if (args[0] === 'root' && args[1] === '-g') {
      return { code: 0, stdout: `${globalRoot}\n`, stderr: '' }
    }
    if (args[0] === 'view') {
      return { code: 0, stdout: '0.2.0\n', stderr: '' }
    }
    await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.2.0' }))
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
    locksDir: path.join(root, 'locks'),
    runExec,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'updated',
    method: 'npm',
    previous: '0.1.1',
    version: '0.2.0',
    target: `npm install --global pandabrew@0.2.0 --registry=${origin}`,
  })
  expect(calls).toEqual([
    'npm root -g',
    `npm view pandabrew dist-tags.latest --registry=${origin}`,
    `npm install --global pandabrew@0.2.0 --registry=${origin}`,
  ])
})

test('fails with SYSTEM_ERROR when npm or pnpm config get registry fails instead of falling back to registry.npmjs.org', async () => {
  // Arrange
  const root = await tempDir('pm-config-registry-fail')
  const globalRoot = path.join(root, 'lib', 'node_modules')
  const pkgDir = path.join(globalRoot, 'pandabrew')
  await mkdir(pkgDir, { recursive: true })
  const packageJsonPath = path.join(pkgDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const runExec = async (_command: string, args: string[]): Promise<ExecResult> => {
    if (args[0] === 'root' && args[1] === '-g') {
      return { code: 0, stdout: `${globalRoot}\n`, stderr: '' }
    }
    return { code: 1, stdout: '', stderr: 'broken .npmrc\n' }
  }
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls++
    throw new Error('fetch should not run when config get registry fails')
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
      locksDir: path.join(root, 'locks'),
      runExec,
    })
  } finally {
    globalThis.fetch = originalFetch
  }

  // Assert
  expect(fetchCalls).toBe(0)
  expect(outcome).toEqual({
    status: 'failed',
    method: 'npm',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: 'Could not determine the npm registry: broken .npmrc',
    hint: 'Check `npm config get registry` or set PANDABREW_NPM_REGISTRY_URL.',
  })
})

test('refuses to replace a binary modified in place during release lookup', async () => {
  // Arrange
  const dir = await tempDir('binary-modified-during-fetch')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const nextBinary = makeGzippedBinary('0.3.0')
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/laststance/pandabrew/releases?per_page=100') {
      // Rewrite the same inode in place while releases are being fetched.
      void writeFile(binaryPath, '#!/bin/sh\necho "0.1.5" # rewritten in place\n').then(() => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify([
            {
              tag_name: 'v0.3.0',
              draft: false,
              prerelease: false,
              published_at: '2026-01-02T00:00:00Z',
              assets: [
                {
                  name: 'panda-darwin-arm64.gz',
                  size: nextBinary.gzipped.length,
                  browser_download_url: `${origin}/downloads/panda.gz`,
                  digest: `sha256:${nextBinary.sha256}`,
                },
              ],
            },
          ]),
        )
      })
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
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'CONFLICT',
    message: `${binaryPath} changed while Pandabrew was downloading.`,
    hint: 'Run `panda upgrade` again to verify and update the current binary.',
  })
  expect(await readFile(binaryPath, 'utf8')).toBe('#!/bin/sh\necho "0.1.5" # rewritten in place\n')
})

test('recognizes custom PNPM_HOME global installations', async () => {
  // Arrange
  const root = await tempDir('detect-custom-pnpm-home')
  const pnpmHome = path.join(root, 'custom-tools')
  const pnpmDist = path.join(
    pnpmHome,
    'global',
    '5',
    '.pnpm',
    'pandabrew@0.1.1',
    'node_modules',
    'pandabrew',
    'dist',
  )
  await mkdir(pnpmDist, { recursive: true })
  const pnpmEntry = path.join(pnpmDist, 'bin.mjs')
  await writeFile(pnpmEntry, '// entry\n')

  // Act
  const detected = detectInstallation({
    binaryTarget: undefined,
    execPath: process.execPath,
    entryPath: pnpmEntry,
    env: { PNPM_HOME: pnpmHome },
  })

  // Assert
  expect(detected).toEqual({
    kind: 'package-manager',
    manager: 'pnpm',
    packageName: 'pandabrew',
    packageJsonPath: path.join(
      pnpmHome,
      'global',
      '5',
      'node_modules',
      'pandabrew',
      'package.json',
    ),
  })
})

test('excludes Registry-managed Bin executables even when running under a different PANDABREW_HOME', async () => {
  // Arrange
  const root = await tempDir('detect-managed-other-home')
  const otherHome = path.join(root, 'home-a')
  const activePackagesDir = path.join(root, 'home-b', 'packages')
  const managedBinDir = path.join(otherHome, 'packages', 'panda', '0.1.1', 'bin')
  const otherReceiptsDir = path.join(otherHome, 'receipts')
  await Promise.all([
    mkdir(managedBinDir, { recursive: true }),
    mkdir(otherReceiptsDir, { recursive: true }),
  ])
  const managedBin = await makeBin(managedBinDir, 'panda', '#!/bin/sh\necho 0.1.1\n')
  await writeFile(path.join(otherReceiptsDir, 'panda.json'), JSON.stringify({ name: 'panda' }))

  // Act
  const detected = detectInstallation({
    binaryTarget: 'darwin-arm64',
    execPath: managedBin,
    entryPath: undefined,
    packagesDir: activePackagesDir,
    env: { PANDABREW_HOME: path.join(root, 'home-b') },
  })

  // Assert
  expect(detected).toEqual({ kind: 'local', reason: 'managed by a Package Receipt' })
})

test('serializes concurrent global package-manager updates across different PANDABREW_HOME values without downgrading', async () => {
  // Arrange
  const root = await tempDir('pm-cross-home-lock')
  const globalRoot = path.join(root, 'lib', 'node_modules')
  const pkgDir = path.join(globalRoot, 'pandabrew')
  await mkdir(pkgDir, { recursive: true })
  const packageJsonPath = path.join(pkgDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const origin020 = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: '0.2.0' } }))
  })
  const origin030 = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: '0.3.0' } }))
  })
  const installedVersions: string[] = []
  let activeInstalls = 0
  let maxConcurrentInstalls = 0
  const runExec = async (_command: string, args: string[]): Promise<ExecResult> => {
    if (args[0] === 'root' && args[1] === '-g') {
      return { code: 0, stdout: `${globalRoot}\n`, stderr: '' }
    }
    activeInstalls++
    maxConcurrentInstalls = Math.max(maxConcurrentInstalls, activeInstalls)
    const spec = args.find((arg) => arg.startsWith('pandabrew@')) ?? ''
    const version = spec.slice('pandabrew@'.length)
    await new Promise((resolve) => setTimeout(resolve, version === '0.3.0' ? 40 : 10))
    await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version }))
    installedVersions.push(version)
    activeInstalls--
    return { code: 0, stdout: '', stderr: '' }
  }

  // Act
  const [first, second] = await Promise.all([
    updateSelf({
      currentVersion: '0.1.1',
      install: {
        kind: 'package-manager',
        manager: 'npm',
        packageName: 'pandabrew',
        packageJsonPath,
      },
      reporter: silentReporter,
      npmRegistryUrl: origin030,
      env: { PANDABREW_HOME: path.join(root, 'home-a') },
      runExec,
    }),
    updateSelf({
      currentVersion: '0.1.1',
      install: {
        kind: 'package-manager',
        manager: 'npm',
        packageName: 'pandabrew',
        packageJsonPath,
      },
      reporter: silentReporter,
      npmRegistryUrl: origin020,
      env: { PANDABREW_HOME: path.join(root, 'home-b') },
      runExec,
    }),
  ])

  // Assert
  expect(maxConcurrentInstalls).toBe(1)
  if (first.status === 'updated' && second.status === 'current') {
    expect(first.version).toBe('0.3.0')
    expect(second.version).toBe('0.3.0')
    expect(installedVersions).toEqual(['0.3.0'])
  } else {
    expect(second).toMatchObject({ status: 'updated', version: '0.2.0' })
    expect(first).toMatchObject({ status: 'updated', version: '0.3.0' })
    expect(installedVersions).toEqual(['0.2.0', '0.3.0'])
  }
  expect(JSON.parse(await readFile(packageJsonPath, 'utf8'))).toEqual({
    name: 'pandabrew',
    version: '0.3.0',
  })
})

test('rejects a global package manifest whose package name is not pandabrew', async () => {
  // Arrange
  const root = await tempDir('pm-wrong-name')
  const globalRoot = path.join(root, 'lib', 'node_modules')
  const pkgDir = path.join(globalRoot, 'pandabrew')
  await mkdir(pkgDir, { recursive: true })
  const packageJsonPath = path.join(pkgDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'other-cli', version: '0.1.0' }))
  const origin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: '0.2.0' } }))
  })
  const calls: string[] = []
  const runExec = async (command: string, args: string[]): Promise<ExecResult> => {
    calls.push(`${command} ${args.join(' ')}`)
    if (args[0] === 'root' && args[1] === '-g') {
      return { code: 0, stdout: `${globalRoot}\n`, stderr: '' }
    }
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
  expect(outcome).toEqual({
    status: 'failed',
    method: 'npm',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: `Could not verify the installed Pandabrew version at ${packageJsonPath}.`,
    hint: 'Check your global Pandabrew installation and try again.',
  })
  expect(calls).toEqual(['npm root -g'])
})

test('returns skipped instead of current when a newer stable Release lacks the binary for this architecture', async () => {
  // Arrange
  const dir = await tempDir('binary-missing-asset')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const origin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify([
        {
          tag_name: 'v0.3.0',
          draft: false,
          prerelease: false,
          published_at: '2026-01-03T00:00:00Z',
          assets: [
            {
              name: 'panda-darwin-x64.gz',
              size: 100,
              browser_download_url: `${origin}/downloads/panda-darwin-x64.gz`,
            },
          ],
        },
      ]),
    )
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
    status: 'skipped',
    version: '0.1.1',
    reason: 'no darwin-arm64 binary published for 0.3.0',
  })
})

test('blocks redirects from an allowed origin to a remote plaintext HTTP URL and strips Authorization cross-origin', async () => {
  // Arrange
  const dir = await tempDir('binary-redirect-guard')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  let authOnRedirectTarget: string | undefined
  const targetOrigin = await startServer((_request, response) => {
    authOnRedirectTarget = _request.headers.authorization
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify([]))
  })
  const crossOriginRedirector = await startServer((_request, response) => {
    response.writeHead(302, { location: `${targetOrigin}/releases` }).end()
  })
  const downgradeRedirector = await startServer((_request, response) => {
    response.writeHead(302, { location: 'http://evil.example/releases' }).end()
  })

  // Act
  const crossOriginOutcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: crossOriginRedirector,
    trustedTokenOrigin: crossOriginRedirector,
    githubToken: 'secret-token',
  })
  const downgradeOutcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: downgradeRedirector,
  })

  // Assert
  expect(crossOriginOutcome).toEqual({ status: 'current', method: 'binary', version: '0.1.1' })
  expect(authOnRedirectTarget).toBeUndefined()
  expect(downgradeOutcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'GITHUB_ERROR',
    message: 'Release API URL must use HTTPS (got http:).',
    hint: undefined,
  })
})

test('redacts registry credentials from self.target and error output while running package-manager commands from homedir', async () => {
  // Arrange
  const root = await tempDir('pm-redact-and-homedir')
  const globalRoot = path.join(root, 'lib', 'node_modules')
  const pkgDir = path.join(globalRoot, 'pandabrew')
  await mkdir(pkgDir, { recursive: true })
  const packageJsonPath = path.join(pkgDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  const origin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ 'dist-tags': { latest: '0.2.0' } }))
  })
  const queryRegistry = `${origin}/registry?token=abc`
  const userinfoUrl = new URL(`${origin}/registry?token=abc`)
  userinfoUrl.username = 'alice'
  userinfoUrl.password = 'secret'
  const userinfoRegistry = userinfoUrl.href
  const cwds: (string | undefined)[] = []
  let failInstall = false
  const runExec = async (
    _command: string,
    args: string[],
    options?: { cwd?: string },
  ): Promise<ExecResult> => {
    cwds.push(options?.cwd)
    if (args[0] === 'root' && args[1] === '-g') {
      return { code: 0, stdout: `${globalRoot}\n`, stderr: '' }
    }
    if (failInstall) {
      return {
        code: 1,
        stdout: '',
        stderr: `registry failure (${userinfoRegistry}): [${queryRegistry}]\n`,
      }
    }
    await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.2.0' }))
    return { code: 0, stdout: '', stderr: '' }
  }

  // Act
  const updatedOutcome = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'npm',
      packageName: 'pandabrew',
      packageJsonPath,
    },
    reporter: silentReporter,
    npmRegistryUrl: queryRegistry,
    runExec,
  })
  await writeFile(packageJsonPath, JSON.stringify({ name: 'pandabrew', version: '0.1.1' }))
  failInstall = true
  const failedOutcome = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'npm',
      packageName: 'pandabrew',
      packageJsonPath,
    },
    reporter: silentReporter,
    npmRegistryUrl: queryRegistry,
    runExec,
  })
  failInstall = false
  const userinfoOutcome = await updateSelf({
    currentVersion: '0.1.1',
    install: {
      kind: 'package-manager',
      manager: 'npm',
      packageName: 'pandabrew',
      packageJsonPath,
    },
    reporter: silentReporter,
    npmRegistryUrl: userinfoRegistry,
    runExec,
  })

  // Assert
  expect(updatedOutcome).toEqual({
    status: 'updated',
    method: 'npm',
    previous: '0.1.1',
    version: '0.2.0',
    target: `npm install --global pandabrew@0.2.0 --registry=${origin}/registry`,
  })
  expect(failedOutcome).toEqual({
    status: 'failed',
    method: 'npm',
    version: '0.1.1',
    code: 'SYSTEM_ERROR',
    message: `npm install --global pandabrew@0.2.0 --registry=${origin}/registry failed: registry failure (${origin}/registry): [${origin}/registry]`,
    hint: `Run \`npm install --global pandabrew@0.2.0 --registry=${origin}/registry\` yourself to see the full output.`,
  })
  expect(cwds.every((cwd) => cwd === os.homedir())).toBe(true)
  const serializedUserinfo = JSON.stringify(userinfoOutcome)
  expect(serializedUserinfo).not.toContain('alice')
  expect(serializedUserinfo).not.toContain('secret')
  expect(serializedUserinfo).not.toContain('token=abc')
})

test('handles GitHub 429 rate limits, cyclic pagination links, missing checksums, and corrupt gzip downloads cleanly', async () => {
  // Arrange
  const dir = await tempDir('binary-edge-errors')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const rateLimitOrigin = await startServer((_request, response) => {
    response.writeHead(429).end('rate limited')
  })
  const cyclicOrigin = await startServer((_request, response) => {
    response.writeHead(200, {
      'content-type': 'application/json',
      link: `<${cyclicOrigin}/repos/laststance/pandabrew/releases?per_page=100>; rel="next"`,
    })
    response.end(JSON.stringify([]))
  })
  const noChecksumOrigin = await startServer((_request, response) => {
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
              browser_download_url: `${noChecksumOrigin}/downloads/panda.gz`,
            },
          ],
        },
      ]),
    )
  })
  const badGzipBytes = Buffer.from('not-a-gzip-stream')
  const badGzipSha = createHash('sha256').update(badGzipBytes).digest('hex')
  const badGzipOrigin = await startServer((request, response) => {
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
                size: badGzipBytes.length,
                browser_download_url: `${badGzipOrigin}/downloads/panda.gz`,
                digest: `sha256:${badGzipSha}`,
              },
            ],
          },
        ]),
      )
      return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.end(badGzipBytes)
  })

  // Act
  const rateLimited = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: rateLimitOrigin,
  })
  const cyclic = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: cyclicOrigin,
  })
  const noChecksum = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: noChecksumOrigin,
  })
  const badGzip = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: badGzipOrigin,
  })

  // Assert
  expect(rateLimited).toMatchObject({
    status: 'failed',
    code: 'GITHUB_ERROR',
    message: "GitHub's rate limit is used up.",
  })
  expect(cyclic).toMatchObject({
    status: 'failed',
    code: 'GITHUB_ERROR',
    message: 'GitHub returned a cyclic pagination URL.',
  })
  expect(noChecksum).toMatchObject({
    status: 'failed',
    code: 'CHECKSUM_MISMATCH',
    message: 'Release v0.2.0 has no SHA-256 checksum for panda-darwin-arm64.gz.',
  })
  expect(badGzip).toMatchObject({
    status: 'failed',
    code: 'SYSTEM_ERROR',
  })
  expect(badGzip.status === 'failed' && badGzip.message).toContain(
    'Could not unpack panda-darwin-arm64.gz',
  )
})

test('reclaims a lock created before system boot even when its PID is alive, and aborts if destination changes during --version', async () => {
  // Arrange
  const dir = await tempDir('binary-reboot-and-recheck')
  const binaryPath = await makeBin(dir, 'panda', '#!/bin/sh\necho "0.1.1"\n')
  const lockPath = path.join(dir, '.panda.panda-update-lock')
  // Simulate a lock written before the last system reboot with a reused live PID.
  await writeFile(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      token: 'pre-reboot-owner',
      createdAt: Date.now() - os.uptime() * 1000 - 60_000,
    }),
  )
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
                browser_download_url: `${origin}/downloads/panda.gz`,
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
  const runExec = async (command: string): Promise<ExecResult> => {
    if (command === binaryPath) {
      // Simulate install.sh replacing binaryPath while `panda --version` runs.
      await writeFile(binaryPath, '#!/bin/sh\necho "0.3.0" # replaced mid-version\n')
      return { code: 0, stdout: '0.1.1\n', stderr: '' }
    }
    return { code: 0, stdout: '0.2.0\n', stderr: '' }
  }

  // Act
  const outcome = await updateSelf({
    currentVersion: '0.1.1',
    install: { kind: 'binary', target: 'darwin-arm64', executablePath: binaryPath },
    reporter: silentReporter,
    releaseApiUrl: origin,
    runExec,
  })

  // Assert
  expect(outcome).toEqual({
    status: 'failed',
    method: 'binary',
    version: '0.1.1',
    code: 'CONFLICT',
    message: `${binaryPath} changed while Pandabrew was downloading.`,
    hint: 'Run `panda upgrade` again to verify and update the current binary.',
  })
  expect(await readFile(binaryPath, 'utf8')).toBe(
    '#!/bin/sh\necho "0.3.0" # replaced mid-version\n',
  )
})

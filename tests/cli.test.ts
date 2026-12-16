import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'

import { expect, onTestFinished, test } from 'vite-plus/test'

import { exec } from '../src/core/exec.ts'
import { pathExists } from '../src/core/fs.ts'
import { panda } from './support/cli.ts'
import { machOHeader, makeApp, makeBin, tempDir } from './support/fixtures.ts'
import { REGISTRY, createWorld } from './support/world.ts'
import type { World } from './support/world.ts'

/** Registers the world's Registry, as a user does once per Mac. */
async function withRegistry(world: World): Promise<World> {
  await mkdir(world.buildDir, { recursive: true })
  await panda(world, ['registry', 'set', REGISTRY])
  return world
}

test('takes an App from a build folder to another folder through publish, search and install', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.2.0' })

  // Act
  const published = await panda(world, ['publish', app, '--description', 'Says hello', '--json'])
  const searched = await panda(world, ['search', '--json'])
  const installed = await panda(world, ['install', 'hello', '--json'])
  const listed = await panda(world, ['list', '--json'])

  // Assert
  expect(published.json()).toMatchObject({
    name: 'hello',
    version: '1.2.0',
    revision: 0,
    status: 'published',
  })
  expect(searched.json()).toEqual({
    registry: REGISTRY,
    packages: [
      {
        name: 'hello',
        description: 'Says hello',
        latest: {
          version: '1.2.0',
          revision: 0,
          artifact: '1.2.0',
          arch: 'universal',
          runsHere: true,
        },
        installed: null,
      },
    ],
    problems: [],
  })
  const target = path.join(world.paths.appDir, 'Hello.app')
  expect(installed.json()).toMatchObject({
    packages: [{ name: 'hello', status: 'installed', apps: [target] }],
  })
  expect(listed.json()).toMatchObject({
    packages: [
      { name: 'hello', version: '1.2.0', revision: 0, artifact: '1.2.0', apps: [target], bins: [] },
    ],
  })
  expect(await readFile(path.join(target, 'Contents', 'Resources', 'note.txt'), 'utf8')).toBe(
    'bamboo\n',
  )
})

test('shows a republished build as outdated and installs it with upgrade', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.2.0' })
  await panda(world, ['publish', app])
  await panda(world, ['install', 'hello'])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'rebuilt\n')
  await panda(world, ['publish', app])

  // Act
  const outdated = await panda(world, ['outdated', '--json'])
  const upgraded = await panda(world, ['upgrade', '--json'])

  // Assert
  expect(outdated.json()).toMatchObject({
    outdated: [
      {
        name: 'hello',
        installed: { version: '1.2.0', revision: 0, artifact: '1.2.0' },
        latest: { version: '1.2.0', revision: 1, artifact: '1.2.0_1' },
      },
    ],
  })
  expect(upgraded.json()).toMatchObject({
    upgraded: [
      {
        name: 'hello',
        version: '1.2.0',
        revision: 1,
        artifact: '1.2.0_1',
        previous: { version: '1.2.0', revision: 0, artifact: '1.2.0' },
      },
    ],
    current: [],
  })
  const note = path.join(world.paths.appDir, 'Hello.app', 'Contents', 'Resources', 'note.txt')
  expect(await readFile(note, 'utf8')).toBe('rebuilt\n')
})

test('installs a Bin that can then be run by its name', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const bin = await makeBin(world.buildDir, 'hello', '#!/bin/sh\necho "hello from the bin"\n')
  await panda(world, ['publish', bin, '--version', '0.1.0'])

  // Act
  const installed = await panda(world, ['install', 'hello', '--json'])

  // Assert
  expect(installed.code).toBe(0)
  expect((await exec(path.join(world.paths.binDir, 'hello'), [])).stdout).toBe(
    'hello from the bin\n',
  )
})

test('lists every published Artifact of a Package with info, newest first', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await panda(world, ['publish', app])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'rebuilt\n')
  await panda(world, ['publish', app])

  // Act
  const info = await panda(world, ['info', 'hello', '--json'])

  // Assert
  expect(info.json()).toMatchObject({
    name: 'hello',
    registry: REGISTRY,
    latest: {
      version: '1.0.0',
      revision: 1,
      artifact: '1.0.0_1',
      arch: 'universal',
      runsHere: true,
    },
    installed: null,
    apps: ['Hello.app'],
    artifacts: [
      { version: '1.0.0', revision: 1, artifact: '1.0.0_1', arch: 'universal' },
      { version: '1.0.0', revision: 0, artifact: '1.0.0', arch: 'universal' },
    ],
  })
})

test('uninstalls with the rm alias and leaves the App in the Trash', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  await panda(world, ['publish', await makeApp(world.buildDir, 'Hello.app')])
  await panda(world, ['install', 'hello'])

  // Act
  const removed = await panda(world, ['rm', 'hello', '--json'])

  // Assert
  expect(removed.code).toBe(0)
  expect(await pathExists(path.join(world.paths.appDir, 'Hello.app'))).toBe(false)
  expect(await pathExists(path.join(world.paths.trashDir ?? '', 'Hello.app'))).toBe(true)
  expect((await panda(world, ['ls', '--json'])).json()).toEqual({ packages: [] })
})

test('creates a private Registry with registry init and uses it from then on', async () => {
  // Arrange
  const world = await createWorld()
  await mkdir(world.buildDir, { recursive: true })

  // Act
  const created = await panda(world, ['registry', 'init', 'panda-tester/my-apps', '--json'])
  const shown = await panda(world, ['registry', 'show', '--json'])

  // Assert
  expect(created.json()).toMatchObject({
    registry: 'panda-tester/my-apps',
    private: true,
    created: true,
  })
  expect(shown.json()).toEqual({ registry: 'panda-tester/my-apps' })
  expect(world.github.repo('panda-tester/my-apps').private).toBe(true)
  expect(world.github.repo('panda-tester/my-apps').files.get('README.md')).toContain(
    'panda registry set panda-tester/my-apps',
  )
})

test('accepts the web address of a repository for registry set', async () => {
  // Arrange
  const world = await createWorld()
  await mkdir(world.buildDir, { recursive: true })

  // Act
  const set = await panda(world, [
    'registry',
    'set',
    `https://github.com/${REGISTRY}.git`,
    '--json',
  ])

  // Assert
  expect(set.json()).toMatchObject({ registry: REGISTRY, private: true, canPublish: true })
})

test('exits with an error that names registry set when no Registry is registered', async () => {
  // Arrange
  const world = await createWorld()
  await mkdir(world.buildDir, { recursive: true })

  // Act
  const result = await panda(world, ['search', '--json'])

  // Assert
  expect(result.code).toBe(1)
  expect(result.json()).toMatchObject({
    code: 'NO_REGISTRY',
    message: 'No Registry is registered on this Mac.',
  })
})

test('exits with an error instead of replacing an App it did not install, until --force is given', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  await panda(world, ['publish', await makeApp(world.buildDir, 'Hello.app')])
  const existing = await makeApp(world.paths.appDir, 'Hello.app')
  await writeFile(path.join(existing, 'Contents', 'Resources', 'note.txt'), 'copied by hand\n')

  // Act
  const refused = await panda(world, ['install', 'hello', '--json'])
  const forced = await panda(world, ['install', 'hello', '--force', '--json'])

  // Assert
  expect(refused.code).toBe(1)
  expect(refused.json()).toMatchObject({ code: 'NEEDS_FORCE' })
  expect(forced.code).toBe(0)
  expect(await readFile(path.join(existing, 'Contents', 'Resources', 'note.txt'), 'utf8')).toBe(
    'bamboo\n',
  )
})

test('reports a rejected GitHub token with a hint about how to log in', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())

  // Act
  const result = await panda(world, ['search', '--json'], {
    env: { PANDABREW_GITHUB_TOKEN: 'expired' },
  })

  // Assert
  expect(result.code).toBe(1)
  expect(result.json()).toMatchObject({
    code: 'NO_TOKEN',
    message: 'GitHub rejected the token.',
  })
})

test('passes every doctor check in a working setup', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  await mkdir(world.paths.appDir, { recursive: true })

  // Act
  const result = await panda(world, ['doctor', '--json'])

  // Assert
  expect(result.json()).toMatchObject({
    ok: true,
    checks: [
      { name: 'GitHub token', status: 'ok', detail: 'panda-tester, from PANDABREW_GITHUB_TOKEN' },
      {
        name: 'Registry',
        status: 'ok',
        detail: 'panda-tester/registry, private, read and publish',
      },
      { name: 'App folder', status: 'ok' },
      { name: 'Bin folder', status: 'ok' },
      { name: 'Installed Packages', status: 'ok', detail: '0 installed, all in place' },
      { name: 'Replaced Apps', status: 'ok', detail: 'none kept' },
    ],
  })
  expect(result.code).toBe(0)
})

test('fails doctor with exit code 1 when no Registry is registered, and still lists every check', async () => {
  // Arrange
  const world = await createWorld()
  await mkdir(world.buildDir, { recursive: true })
  await mkdir(world.paths.appDir, { recursive: true })

  // Act
  const result = await panda(world, ['doctor', '--json'], { env: { PATH: '/usr/bin:/bin' } })

  // Assert
  expect(result.code).toBe(1)
  expect(result.json()).toMatchObject({
    ok: false,
    checks: [
      { name: 'GitHub token', status: 'ok' },
      {
        name: 'Registry',
        status: 'fail',
        detail: 'none registered; run `panda registry set <owner/repo>`',
      },
      { name: 'App folder', status: 'ok' },
      { name: 'Bin folder', status: 'warn' },
      { name: 'Installed Packages', status: 'ok' },
      { name: 'Replaced Apps', status: 'ok' },
    ],
  })
})

test('points doctor at a Bin whose file was deleted by hand and at an App folder that cannot be written', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  await world.publish([await makeBin(world.buildDir, 'hello')], { version: '0.1.0' })
  await panda(world, ['install', 'hello'])
  await rm(world.paths.packagesDir, { recursive: true })
  // An App folder that exists and cannot be written; one that is merely missing is made by an Install.
  await mkdir(world.paths.appDir, { recursive: true, mode: 0o555 })

  // Act
  const result = await panda(world, ['doctor', '--json'])

  // Assert
  const checks = (result.json() as { checks: { name: string; status: string; detail: string }[] })
    .checks
  expect(checks.find((check) => check.name === 'Installed Packages')).toEqual({
    name: 'Installed Packages',
    status: 'warn',
    detail: `missing: ${path.join(world.paths.binDir, 'hello')}; reinstall with \`panda install\``,
  })
  expect(checks.find((check) => check.name === 'App folder')).toEqual({
    name: 'App folder',
    status: 'fail',
    detail: `${world.paths.appDir} is not writable; set PANDABREW_APP_DIR`,
  })
  expect(result.code).toBe(1)
})

test('prints a dry run plan without uploading anything', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '3.0.0' })

  // Act
  const result = await panda(world, ['publish', app, '--dry-run', '--json'])

  // Assert
  expect(result.json()).toMatchObject({
    status: 'dry-run',
    name: 'hello',
    version: '3.0.0',
    newPackage: true,
  })
  expect(world.repo.releases).toEqual([])
})

test('shows a person the installed Packages as a table and progress lines during an install', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  await panda(world, ['publish', await makeApp(world.buildDir, 'Hello.app', { version: '1.2.0' })])

  // Act
  const installed = await panda(world, ['install', 'hello'], { tty: true })
  const listed = await panda(world, ['list'], { tty: true })

  // Assert
  const target = path.join(world.paths.appDir, 'Hello.app')
  expect(installed.stdout).toContain('🐼 Installing hello 1.2.0')
  expect(installed.stdout).toContain(`✓ ${target}`)
  expect(installed.stdout).toContain('🎋 hello 1.2.0 installed')
  expect(listed.stdout).toContain(`hello  1.2.0  ${target}`)
})

test('shows in search and info the Artifact this Mac would install, not a newer one built for the other architecture', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const other = process.arch === 'arm64' ? 'x64' : 'arm64'
  await world.publish([await makeBin(world.buildDir, 'hello')], { version: '0.1.0' })
  const native = await makeBin(path.join(world.buildDir, 'native'), 'hello', machOHeader([other]))
  await world.publish([native], { version: '0.2.0' })

  // Act
  const search = await panda(world, ['search', '--json'])
  const info = await panda(world, ['info', 'hello', '--json'])

  // Assert
  expect(search.json()).toMatchObject({
    packages: [{ name: 'hello', latest: { artifact: '0.1.0', arch: 'universal', runsHere: true } }],
  })
  expect(info.json()).toMatchObject({
    latest: { artifact: '0.1.0', arch: 'universal', runsHere: true },
    artifacts: [{ artifact: '0.2.0' }, { artifact: '0.1.0' }],
  })
})

test('says in search that the only Artifact of a Package does not run on this Mac', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const other = process.arch === 'arm64' ? 'x64' : 'arm64'
  const native = await makeBin(world.buildDir, 'hello', machOHeader([other]))
  await world.publish([native], { version: '0.2.0' })

  // Act
  const search = await panda(world, ['search', '--json'])
  const table = await panda(world, ['search'], { tty: true })

  // Assert
  expect(search.json()).toMatchObject({
    packages: [{ name: 'hello', latest: { artifact: '0.2.0', arch: other, runsHere: false } }],
  })
  expect(table.stdout).toContain(`hello  0.2.0 (${other} only)`)
})

test('registers an MCP server command that starts Pandabrew, never the npm package named panda', async () => {
  // Arrange
  const world = await createWorld()
  await mkdir(world.buildDir, { recursive: true })
  const tools = await tempDir('tools')
  const calls = path.join(tools, 'npx-calls.txt')
  // A recording npx: the real one would write to the agents installed on this Mac.
  await writeFile(path.join(tools, 'npx'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n`, {
    mode: 0o755,
  })

  // Act
  await panda(world, ['mcp', 'add'], {
    env: { HOME: await tempDir('home'), PATH: `${tools}:/usr/bin:/bin` },
  })

  // Assert
  const registered = await readFile(calls, 'utf8')
  // The npm package by its real name, or the standalone binary by its path.
  expect(registered).toMatch(/npx pandabrew(@[\d.]+)? --mcp|env \S+panda-darwin-(arm64|x64) --mcp/)
  expect(registered).not.toContain('npx panda ')
  // add-mcp reads no quotes: it splits the command on spaces, unless it starts with "/".
  const target = registered
    .trim()
    .replace(/^add-mcp /, '')
    .replace(/ --name panda.*$/, '')
  const [command = '', ...args] = target.startsWith('/') ? [target] : target.split(' ')
  expect(command).not.toMatch(/['"]/)
  expect(args.at(-1)).toBe('--mcp')
})

test('exits with 1 and says to update Pandabrew when the Manifest of an installed Package cannot be read', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const bin = await makeBin(world.buildDir, 'hello', '#!/bin/sh\necho one\n')
  await world.publish([bin], { version: '0.1.0' })
  await panda(world, ['install', 'hello'])
  // A later Pandabrew published an Artifact with something this version does not know.
  const manifest = JSON.parse(world.repo.files.get('packages/hello.json') ?? '') as {
    artifacts: Record<string, unknown>[]
  }
  manifest.artifacts.push({ ...manifest.artifacts[0], version: '0.2.0', arch: 'arm64e' })
  world.repo.files.set('packages/hello.json', JSON.stringify(manifest))

  // Act
  const result = await panda(world, ['upgrade', '--json'])

  // Assert
  expect(result.code).toBe(1)
  expect(result.json()).toMatchObject({
    upgraded: [],
    failed: [
      {
        name: 'hello',
        code: 'INVALID_MANIFEST',
        hint: 'It may have been written by a newer Pandabrew. Run `panda --update`.',
      },
    ],
  })
})

test('exits with 1 and lists the Package under failed when an upgrade needs an answer nobody can give', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const bin = await makeBin(world.buildDir, 'hello', '#!/bin/sh\necho one\n')
  await world.publish([bin], { version: '0.1.0' })
  await panda(world, ['install', 'hello'])
  const link = path.join(world.paths.binDir, 'hello')
  await rm(link)
  await writeFile(link, '#!/bin/sh\necho mine\n')
  await writeFile(bin, '#!/bin/sh\necho two\n')
  await world.publish([bin])

  // Act
  const result = await panda(world, ['upgrade', '--json'])

  // Assert
  expect(result.code).toBe(1)
  expect(result.json()).toMatchObject({
    upgraded: [],
    failed: [{ name: 'hello', code: 'NEEDS_FORCE' }],
  })
  expect(await readFile(link, 'utf8')).toBe('#!/bin/sh\necho mine\n')
})

test('passes the App folder check of doctor when the folder is not there yet but can be created', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())

  // Act
  const result = await panda(world, ['doctor', '--json'])

  // Assert
  const checks = (result.json() as { checks: { name: string; status: string }[] }).checks
  expect(checks.find((check) => check.name === 'App folder')?.status).toBe('ok')
  expect(result.code).toBe(0)
})

test('warns only about kept Apps among the replaced, and clears a holder the user emptied', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const holder = path.join(world.paths.replacedDir, 'app-kept')
  await mkdir(path.join(holder, 'Hello.app'), { recursive: true })
  await writeFile(path.join(holder, '.DS_Store'), 'noise\n')
  const emptied = path.join(world.paths.replacedDir, 'app-empty')
  await mkdir(emptied, { recursive: true })
  await writeFile(path.join(emptied, '.DS_Store'), 'noise\n')

  // Act
  const result = await panda(world, ['doctor', '--json'])

  // Assert
  const checks = (result.json() as { checks: { name: string; status: string; detail: string }[] })
    .checks
  const replaced = checks.find((check) => check.name === 'Replaced Apps')
  expect(replaced?.status).toBe('warn')
  expect(replaced?.detail).toContain('Hello.app')
  expect(replaced?.detail).not.toContain('.DS_Store')
  expect(await pathExists(emptied)).toBe(false)
  expect(await pathExists(holder)).toBe(true)
})

test('unpublishes a single Artifact and then the whole Package through the CLI', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await panda(world, ['publish', app])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'rebuilt\n')
  await panda(world, ['publish', app])

  // Act
  const dryRun = await panda(world, ['unpublish', 'hello@1.0.0', '--dry-run', '--json'])
  const refused = await panda(world, ['unpublish', 'hello@1.0.0', '--json'])
  const single = await panda(world, ['unpublish', 'hello@1.0.0', '--force', '--json'])
  const whole = await panda(world, ['unpublish', 'hello', '--force', '--json'])
  const searchAfter = await panda(world, ['search', '--json'])

  // Assert
  expect(dryRun.code).toBe(0)
  expect(dryRun.json()).toMatchObject({
    packages: [{ name: 'hello', status: 'dry-run', packageRemoved: false, remaining: 1 }],
  })
  expect(refused.code).toBe(1)
  expect(refused.json()).toMatchObject({ code: 'NEEDS_FORCE' })
  expect(single.code).toBe(0)
  expect(single.json()).toMatchObject({
    packages: [
      {
        name: 'hello',
        status: 'unpublished',
        packageRemoved: false,
        remaining: 1,
        removed: [{ version: '1.0.0', revision: 0, artifact: '1.0.0' }],
      },
    ],
  })
  expect(whole.code).toBe(0)
  expect(whole.json()).toMatchObject({
    packages: [
      {
        name: 'hello',
        status: 'unpublished',
        packageRemoved: true,
        remaining: 0,
        removed: [{ version: '1.0.0', revision: 1, artifact: '1.0.0_1' }],
      },
    ],
  })
  expect(searchAfter.json()).toMatchObject({ packages: [] })
  expect(world.repo.releases).toEqual([])
})

test('shows a person the dry-run plan and progress lines for unpublish in a terminal', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await panda(world, ['publish', app])
  await panda(world, ['install', 'hello'])

  // Act
  const dryRun = await panda(world, ['unpublish', 'hello', '--dry-run'], { tty: true })
  const removed = await panda(world, ['unpublish', 'hello', '--force'], { tty: true })

  // Assert
  expect(dryRun.code).toBe(0)
  expect(dryRun.stdout).toContain('Package    hello')
  expect(dryRun.stdout).toContain('Action     Delete Package (Manifest and Releases)')
  expect(removed.code).toBe(0)
  expect(removed.stdout).toContain('🐼 Unpublishing hello (1 Artifact)')
  expect(removed.stdout).toContain('✓ Removed packages/hello.json')
  expect(removed.stdout).toContain('panda uninstall hello')
  expect(removed.stdout).toContain(`🎋 hello unpublished from ${REGISTRY}`)
})

test('aborts a stalled upload through the built CLI binary instead of hanging forever', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  const stallServer = http.createServer((request, response) => {
    request.resume()
    request.on('end', () => {
      response.writeHead(201, { 'content-type': 'application/json' })
      response.write('{"id":')
    })
  })
  await new Promise<void>((resolve) => stallServer.listen(0, '127.0.0.1', resolve))
  const stallOrigin = `http://127.0.0.1:${(stallServer.address() as AddressInfo).port}`
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        stallServer.closeAllConnections()
        stallServer.close(() => resolve())
      }),
  )

  // Act
  const result = await panda(world, ['publish', app, '--json'], {
    env: {
      PANDABREW_GITHUB_UPLOADS_URL: stallOrigin,
      PANDABREW_IDLE_TIMEOUT_MS: '200',
    },
  })

  // Assert
  expect(result.code).toBe(1)
  expect(result.json()).toMatchObject({
    code: 'GITHUB_ERROR',
    message: 'The upload stalled with no progress for 200ms.',
  })
  // Upload rollback removed the Release created for this stalled attempt.
  expect(world.repo.releases).toEqual([])
})

test('aborts a stalled download through the built CLI binary instead of hanging forever', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await panda(world, ['publish', app])
  const stallStorage = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '100' })
    response.write(Buffer.from('partial'))
  })
  await new Promise<void>((resolve) => stallStorage.listen(0, '127.0.0.1', resolve))
  const stallOrigin = `http://127.0.0.1:${(stallStorage.address() as AddressInfo).port}`
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        stallStorage.closeAllConnections()
        stallStorage.close(() => resolve())
      }),
  )
  // Redirect the asset download to the stalled server.
  world.github.failNext({ method: 'GET', path: /\/releases\/assets\/\d+$/ }, 302, 'Found', {
    location: `${stallOrigin}/stalled.tar.zst`,
  })

  // Act
  const result = await panda(world, ['install', 'hello', '--json'], {
    env: { PANDABREW_IDLE_TIMEOUT_MS: '200' },
  })

  // Assert
  expect(result.code).toBe(1)
  expect(result.json()).toMatchObject({
    code: 'GITHUB_ERROR',
    message: 'The download stalled with no progress for 200ms.',
  })
})

test('uses made-up repository names in registry help examples', async () => {
  // Arrange
  const world = await createWorld()
  await mkdir(world.buildDir, { recursive: true })

  // Act
  const setHelp = await panda(world, ['registry', 'set', '--help'])
  const initHelp = await panda(world, ['registry', 'init', '--help'])

  // Assert
  expect(setHelp.stdout).toContain('you/my-apps')
  expect(setHelp.stdout).not.toContain('pandabrew-registry')
  expect(initHelp.stdout).toContain('you/my-apps')
  expect(initHelp.stdout).not.toContain('pandabrew-registry')
})

test('suggests uninstall only once when multiple unpublished targets affect the same installed Package', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await panda(world, ['publish', app])
  await panda(world, ['install', 'hello'])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'rebuilt\n')
  await panda(world, ['publish', app])

  // Act
  const result = await panda(world, [
    'unpublish',
    'hello@1.0.0',
    'hello@1.0.0_1',
    '--force',
    '--json',
    '--full-output',
  ])

  // Assert
  expect(result.code).toBe(0)
  expect(result.json()).toMatchObject({
    ok: true,
    meta: {
      cta: {
        commands: [
          {
            command: 'panda uninstall hello',
            description: 'remove it from this Mac too',
          },
        ],
      },
    },
  })
})

test('simulates cumulative Artifact removals in --dry-run and rejects overlapping targets before mutating', async () => {
  // Arrange
  const world = await withRegistry(await createWorld())
  const app = await makeApp(world.buildDir, 'Hello.app', { version: '1.0.0' })
  await panda(world, ['publish', app])
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'rebuilt\n')
  await panda(world, ['publish', app])

  // Act
  const dryRun = await panda(world, [
    'unpublish',
    'hello@1.0.0',
    'hello@1.0.0_1',
    '--dry-run',
    '--json',
  ])
  const overlap = await panda(world, ['unpublish', 'hello', 'hello@1.0.0', '--force', '--json'])

  // Assert
  expect(dryRun.code).toBe(0)
  expect(dryRun.json()).toMatchObject({
    packages: [
      { name: 'hello', status: 'dry-run', packageRemoved: false, remaining: 1 },
      { name: 'hello', status: 'dry-run', packageRemoved: true, remaining: 0 },
    ],
  })
  expect(overlap.code).toBe(1)
  expect(overlap.json()).toMatchObject({ code: 'INVALID_INPUT' })
  expect(world.manifest('hello')?.artifacts).toHaveLength(2)
})

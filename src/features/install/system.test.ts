import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, readdir } from 'node:fs/promises'
import path from 'node:path'

import { expect, onTestFinished, test } from 'vite-plus/test'

import { pandaErrorOf } from '../../../tests/support/errors.ts'
import { makeApp, tempDir } from '../../../tests/support/fixtures.ts'
import { exec } from '../../core/exec.ts'
import { resolvePaths } from '../../core/paths.ts'
import { createMacSystem } from './system.ts'
import type { MacSystem } from './system.ts'

/**
 * Starts a real process whose executable lies inside an App bundle, the way a running App looks to `ps`.
 * The executable is a copy of `/bin/sleep`, so it ignores the quit request of an App and ends on SIGTERM.
 *
 * `/bin/sleep` is a platform binary: its signature only validly runs from the system volume, and a copy
 * is killed as invalid ("Code Signature Invalid", with a "damaged" dialog). The copy is signed again
 * ad-hoc, which drops the platform constraint. A shell script cannot stand in: `exec` replaces the
 * process image, so `ps` no longer shows the bundle path the lookup matches on.
 */
async function startNapper(root: string): Promise<{ app: string; pid: number }> {
  const app = await makeApp(root, 'Napper.app', { executable: 'napper' })
  const binary = path.join(app, 'Contents', 'MacOS', 'napper')
  await copyFile('/bin/sleep', binary)
  const signed = await exec('/usr/bin/codesign', ['--force', '--sign', '-', binary])
  if (signed.code !== 0) throw new Error(`codesign of the napper failed: ${signed.stderr}`)
  const child = spawn(binary, ['60'], { stdio: 'ignore' })
  // Kill and await the exit even when the test failed, so no napper is left behind
  // before the temporary folder is removed.
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
    }
  })
  return { app, pid: child.pid ?? -1 }
}

/** The real macOS side effects, with the Trash redirected into the test's own folder and the waits shortened. */
function systemIn(root: string): MacSystem {
  return createMacSystem(
    resolvePaths(
      { PANDABREW_HOME: path.join(root, 'home'), PANDABREW_TRASH_DIR: path.join(root, 'Trash') },
      root,
    ),
    // The napper never quits by itself, so a short wait is enough to prove the App was left alone.
    { quitMs: 1_000, termMs: 2_000 },
  )
}

test('recognises a running App by the path of its executable, and no other App', async () => {
  // Arrange
  const root = await tempDir('system')
  const { app, pid } = await startNapper(root)
  const system = systemIn(root)

  // Act
  const running = await system.runningPids(app)
  const other = await system.runningPids(path.join(root, 'Nap.app'))

  // Assert
  expect(running).toEqual([pid])
  expect(other).toEqual([])
})

test('ends an App that does not answer the request to quit when it is forced', async () => {
  // Arrange
  const root = await tempDir('system')
  const { app, pid } = await startNapper(root)
  const system = systemIn(root)

  // Act
  await system.quitApp(app, [pid], true)

  // Assert
  expect(await system.runningPids(app)).toEqual([])
}, 10_000)

test('leaves an App that does not quit running unless it is forced, because it may hold unsaved work', async () => {
  // Arrange
  const root = await tempDir('system')
  const { app, pid } = await startNapper(root)
  const system = systemIn(root)

  // Act
  const error = await pandaErrorOf(system.quitApp(app, [pid], false))

  // Assert
  expect(error.code).toBe('SYSTEM_ERROR')
  expect(error.message).toBe('Napper.app did not quit.')
  expect(await system.runningPids(app)).toEqual([pid])
}, 10_000)

test('numbers a second item of the same name in the Trash instead of replacing the first', async () => {
  // Arrange
  const root = await tempDir('system')
  const system = systemIn(root)
  const first = await makeApp(path.join(root, 'first'), 'Hello.app')
  const second = await makeApp(path.join(root, 'second'), 'Hello.app')

  // Act
  await system.trash(first)
  await system.trash(second)

  // Assert
  expect((await readdir(path.join(root, 'Trash'))).sort()).toEqual(['Hello 2.app', 'Hello.app'])
})

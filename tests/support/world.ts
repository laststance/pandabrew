import path from 'node:path'

import { resolvePaths } from '../../src/core/paths.ts'
import type { PandaPaths } from '../../src/core/paths.ts'
import type { Prompter } from '../../src/core/prompter.ts'
import { silentReporter } from '../../src/core/reporter.ts'
import type { InstallContext } from '../../src/features/install/install.ts'
import { ReceiptStore } from '../../src/features/install/receipts.ts'
import { createMacSystem } from '../../src/features/install/system.ts'
import type { MacSystem } from '../../src/features/install/system.ts'
import { publishPackage } from '../../src/features/publish/publish.ts'
import type {
  PublishContext,
  PublishOptions,
  PublishOutcome,
} from '../../src/features/publish/publish.ts'
import { unpublishPackage } from '../../src/features/publish/unpublish.ts'
import type {
  UnpublishContext,
  UnpublishOptions,
  UnpublishOutcome,
} from '../../src/features/publish/unpublish.ts'
import { GitHubClient } from '../../src/features/registry/github.ts'
import { parseManifest, parsePackageSpec } from '../../src/features/registry/manifest.ts'
import type { Manifest } from '../../src/features/registry/manifest.ts'
import { Registry } from '../../src/features/registry/registry.ts'
import { startFakeGitHub } from './fake-github.ts'
import type { FakeGitHub, FakeRepo } from './fake-github.ts'
import { tempDir } from './fixtures.ts'

/** The name of the Registry every world starts with. */
export const REGISTRY = 'panda-tester/registry'

/** A {@link MacSystem} whose running apps are decided by the test. */
export type FakeSystem = MacSystem & {
  /** Paths of the Apps that count as running. */
  running: Set<string>
  /** Paths of the Apps that were asked to quit, in order. */
  quit: string[]
  /** For each of them, whether an App that stays open was allowed to be ended. */
  forced: boolean[]
  /** Paths of the Apps that were opened, in order. */
  launched: string[]
}

/** A {@link Prompter} that answers from a list and remembers the questions. */
export type FakePrompter = Prompter & {
  /** The questions asked so far. */
  asked: string[]
}

/** One isolated Mac and one fake GitHub for a test. */
export type World = {
  github: FakeGitHub
  /** The Registry repository on the fake GitHub. */
  repo: FakeRepo
  /** A folder for the test's own build output. */
  buildDir: string
  paths: PandaPaths
  registry: Registry
  receipts: ReceiptStore
  system: FakeSystem
  /** The environment a spawned CLI needs to live in this world. */
  env: Record<string, string>
  /** Builds the context of install, upgrade and uninstall; nobody answers questions unless a prompter is given. */
  installContext(overrides?: Partial<InstallContext>): InstallContext
  publishContext(): PublishContext
  /** Publishes paths with the real use case. */
  publish(inputs: string[], options?: Partial<PublishOptions>): Promise<PublishOutcome>
  unpublishContext(overrides?: Partial<UnpublishContext>): UnpublishContext
  /** Unpublishes a Package or exact Artifact spec with the real use case. */
  unpublish(spec: string, options?: Partial<UnpublishOptions>): Promise<UnpublishOutcome>
  /** Reads a Manifest straight from the fake repository; `undefined` when it has none. */
  manifest(name: string): Manifest | undefined
}

/**
 * Creates a {@link Prompter} that gives the listed answers in order, then "no".
 *
 * @param answers - The answers to give.
 */
export function fakePrompter(...answers: boolean[]): FakePrompter {
  const asked: string[] = []
  return {
    asked,
    confirm(message) {
      asked.push(message)
      return Promise.resolve(answers.shift() ?? false)
    },
  }
}

/**
 * Sets up everything a use-case test needs: a fake GitHub with one Registry, and
 * temporary folders standing in for `~/.pandabrew`, `/Applications`, the bin folder and the Trash.
 *
 * Files really move and archives are really packed; only GitHub and the question of
 * which apps are running are faked. Everything is removed when the test ends.
 *
 * @returns The world.
 */
export async function createWorld(): Promise<World> {
  const github = await startFakeGitHub()
  const repo = github.addRepo(REGISTRY)
  const root = await tempDir('world')
  const settings = {
    PANDABREW_HOME: path.join(root, 'home'),
    PANDABREW_APP_DIR: path.join(root, 'Applications'),
    PANDABREW_BIN_DIR: path.join(root, 'bin'),
    PANDABREW_TRASH_DIR: path.join(root, 'Trash'),
  }
  const paths = resolvePaths(settings, root)
  const registry = new Registry(
    REGISTRY,
    new GitHubClient({ token: github.token, apiUrl: github.apiUrl, uploadsUrl: github.uploadsUrl }),
  )
  const receipts = new ReceiptStore(paths.receiptsDir)

  const real = createMacSystem(paths)
  const system: FakeSystem = {
    running: new Set(),
    quit: [],
    forced: [],
    launched: [],
    runningPids: (appPath) => Promise.resolve(system.running.has(appPath) ? [4242] : []),
    quitApp(appPath, _pids, force) {
      system.quit.push(appPath)
      system.forced.push(force)
      system.running.delete(appPath)
      return Promise.resolve()
    },
    launchApp(appPath) {
      system.launched.push(appPath)
      system.running.add(appPath)
      return Promise.resolve()
    },
    trash: (target) => real.trash(target),
    stripQuarantine: (target) => real.stripQuarantine(target),
  }

  const now = (): Date => new Date('2026-12-02T03:00:00.000Z')
  const publishContext = (): PublishContext => ({
    paths,
    registry,
    receipts,
    reporter: silentReporter,
    prompter: undefined,
    now,
  })
  const unpublishContext = (overrides: Partial<UnpublishContext> = {}): UnpublishContext => ({
    registry,
    receipts,
    reporter: silentReporter,
    prompter: undefined,
    ...overrides,
  })

  return {
    github,
    repo,
    buildDir: path.join(root, 'build'),
    paths,
    registry,
    receipts,
    system,
    env: {
      ...settings,
      PANDABREW_GITHUB_TOKEN: github.token,
      PANDABREW_GITHUB_API_URL: github.apiUrl,
      PANDABREW_GITHUB_UPLOADS_URL: github.uploadsUrl,
    },
    installContext: (overrides = {}) => ({
      paths,
      registry,
      receipts,
      system,
      reporter: silentReporter,
      prompter: undefined,
      host: 'arm64',
      env: { PATH: `/usr/bin:${paths.binDir}` },
      now,
      ...overrides,
    }),
    publishContext,
    publish: (inputs, options = {}) =>
      publishPackage(publishContext(), inputs, { dryRun: false, force: false, ...options }),
    unpublishContext,
    unpublish: (spec, options = {}) =>
      unpublishPackage(unpublishContext(), parsePackageSpec(spec), {
        dryRun: false,
        force: true,
        ...options,
      }),
    manifest(name) {
      const text = repo.files.get(`packages/${name}.json`)
      return text === undefined ? undefined : parseManifest(text, name)
    },
  }
}

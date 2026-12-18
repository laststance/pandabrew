import { expect, test } from 'vite-plus/test'

import { writeConfig } from '../core/config.ts'
import { PandaError } from '../core/errors.ts'
import { resolvePaths } from '../core/paths.ts'
import { silentReporter } from '../core/reporter.ts'
import { ReceiptStore } from '../features/install/receipts.ts'
import { tempDir } from '../../tests/support/fixtures.ts'
import { lookupToken, openRegistry, selfUpdateContext, tokenForPublicGitHub } from './runtime.ts'
import type { Runtime, TokenLookup } from './runtime.ts'

async function makeRuntime(env: Record<string, string | undefined>): Promise<Runtime> {
  const home = await tempDir('runtime-test')
  const paths = resolvePaths({ PANDABREW_HOME: home })
  return {
    env,
    paths,
    human: false,
    reporter: silentReporter,
    prompter: undefined,
    host: 'arm64',
    receipts: new ReceiptStore(paths.receiptsDir),
  }
}

test('forwards the GitHub token to self-update only when the Registry targets public GitHub', async () => {
  // Arrange
  const ghesRuntime = await makeRuntime({
    PANDABREW_GITHUB_API_URL: 'https://github.enterprise.example/api/v3',
  })
  const publicRuntime = await makeRuntime({
    PANDABREW_GITHUB_API_URL: 'https://api.github.com/',
  })
  const ghesHostRuntime = await makeRuntime({
    GH_HOST: 'github.enterprise.example',
  })
  const defaultRuntime = await makeRuntime({})

  // Act
  const ghesContext = selfUpdateContext(ghesRuntime, 'ghes-secret')
  const ghesHostContext = selfUpdateContext(ghesHostRuntime, 'ghes-secret')
  const publicContext = selfUpdateContext(publicRuntime, 'public-secret')
  const defaultContext = selfUpdateContext(defaultRuntime, 'public-secret')

  // Assert
  expect(tokenForPublicGitHub('tok', undefined)).toBe('tok')
  expect(tokenForPublicGitHub('tok', '')).toBe('tok')
  expect(tokenForPublicGitHub('tok', 'https://api.github.com')).toBe('tok')
  expect(tokenForPublicGitHub('tok', 'https://api.github.com/')).toBe('tok')
  expect(tokenForPublicGitHub('tok', undefined, 'github.com')).toBe('tok')
  expect(tokenForPublicGitHub('tok', undefined, 'github.enterprise.example')).toBeUndefined()
  expect(tokenForPublicGitHub('tok', 'https://github.enterprise.example/api/v3')).toBeUndefined()
  expect(tokenForPublicGitHub('tok', 'http://127.0.0.1:4321')).toBeUndefined()
  expect(tokenForPublicGitHub('tok', 'not-a-valid-url')).toBeUndefined()
  expect(tokenForPublicGitHub('', undefined)).toBeUndefined()
  expect(tokenForPublicGitHub(undefined, undefined)).toBeUndefined()
  expect(ghesContext.githubToken).toBeUndefined()
  expect(ghesHostContext.githubToken).toBeUndefined()
  expect(publicContext.githubToken).toBe('public-secret')
  expect(defaultContext.githubToken).toBe('public-secret')
})

test('preserves NO_REGISTRY precedence and reuses a failed TokenLookup without calling findToken again', async () => {
  // Arrange
  const noRegistryRuntime = await makeRuntime({})
  const missingTokenError = new PandaError('NO_TOKEN', 'No GitHub token found.')
  const failedLookup: TokenLookup = { ok: false, error: missingTokenError }

  const configuredRuntime = await makeRuntime({
    // Present in env to prove openRegistry reuses failedLookup instead of calling findToken again.
    PANDABREW_GITHUB_TOKEN: 'unused',
  })
  await writeConfig(configuredRuntime.paths, { registry: 'you/my-apps' })

  const foundRuntime = await makeRuntime({ PANDABREW_GITHUB_TOKEN: 'env-token' })

  // Act
  const noRegistryError = await openRegistry(noRegistryRuntime, failedLookup).catch(
    (error: unknown) => error,
  )
  const reusedNoTokenError = await openRegistry(configuredRuntime, failedLookup).catch(
    (error: unknown) => error,
  )
  const lookup = await lookupToken(foundRuntime)

  // Assert
  expect(noRegistryError).toBeInstanceOf(PandaError)
  expect((noRegistryError as PandaError).code).toBe('NO_REGISTRY')
  expect(reusedNoTokenError).toBe(missingTokenError)
  expect(lookup).toEqual({ ok: true, token: 'env-token' })
})

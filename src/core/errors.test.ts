import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { expect, test } from 'vite-plus/test'

import { PANDA_ERROR_CODES } from './errors.ts'

test('documents every error code a command can report, and no code that does not exist', async () => {
  // Arrange
  const docs = path.resolve(import.meta.dirname, '../../website/content/docs/commands.mdx')
  const page = await readFile(docs, 'utf8')
  const errors = page.slice(page.indexOf('## Errors'))

  // Act
  const documented = [...errors.matchAll(/^\| `([A-Z_]+)`/gm)].map((match) => match[1])

  // Assert
  expect(documented.toSorted()).toEqual([...PANDA_ERROR_CODES].toSorted())
})

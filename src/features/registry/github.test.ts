import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'

import { expect, onTestFinished, test } from 'vite-plus/test'

import { pathExists } from '../../core/fs.ts'
import { pandaErrorOf } from '../../../tests/support/errors.ts'
import { tempDir } from '../../../tests/support/fixtures.ts'
import { GitHubClient } from './github.ts'

/** Starts a local HTTP server wired to a single handler and closes it when the test ends. */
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

test('aborts an upload that stalls after headers without sending a response body', async () => {
  // Arrange
  const dir = await tempDir('upload-stall')
  const file = path.join(dir, 'pkg.tar.zst')
  const payload = Buffer.alloc(64 * 1024, 0x61)
  await writeFile(file, payload)
  const origin = await startServer((request, response) => {
    request.resume()
    request.on('end', () => {
      // Send status headers, then stall before finishing the JSON body.
      response.writeHead(201, { 'content-type': 'application/json' })
      response.write('{"id":')
    })
  })
  const client = new GitHubClient({
    token: 'tok',
    apiUrl: origin,
    uploadsUrl: origin,
    idleTimeoutMs: 120,
  })

  // Act
  const error = await pandaErrorOf(
    client.uploadAsset('you/my-apps', 1, { name: 'pkg.tar.zst', file, size: payload.length }),
  )

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(error.message).toBe('The upload stalled with no progress for 120ms.')
  expect(error.hint).toBe('Check the network connection and try again.')
})

test('aborts an upload when the server stops reading mid-transfer', async () => {
  // Arrange
  const dir = await tempDir('upload-mid-stall')
  const file = path.join(dir, 'pkg.tar.zst')
  // Large enough to fill socket + stream buffers so backpressure halts meter reads.
  const payload = Buffer.alloc(4 * 1024 * 1024, 0x62)
  await writeFile(file, payload)
  const origin = await startServer((request) => {
    // Pause the incoming socket without replying to simulate a silently hung upload.
    request.pause()
  })
  const client = new GitHubClient({
    token: 'tok',
    apiUrl: origin,
    uploadsUrl: origin,
    idleTimeoutMs: 150,
  })

  // Act
  const error = await pandaErrorOf(
    client.uploadAsset('you/my-apps', 1, { name: 'pkg.tar.zst', file, size: payload.length }),
  )

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(error.message).toBe('The upload stalled with no progress for 150ms.')
  expect(error.hint).toBe('Check the network connection and try again.')
})

test('aborts a redirected download that stalls mid-stream and deletes the partial file', async () => {
  // Arrange
  const dir = await tempDir('download-stall')
  const destination = path.join(dir, 'archive.tar.zst')
  const origin = await startServer((request, response) => {
    if (request.url === '/repos/you/my-apps/releases/assets/42') {
      response.writeHead(302, { location: `${origin}/storage/42` }).end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '100' })
    response.write(Buffer.from('partial-bytes'))
    // Never end the response so the stream stalls mid-transfer.
  })
  const client = new GitHubClient({
    token: 'tok',
    apiUrl: origin,
    idleTimeoutMs: 120,
  })

  // Act
  const error = await pandaErrorOf(client.downloadAsset('you/my-apps', 42, destination))

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(error.message).toBe('The download stalled with no progress for 120ms.')
  expect(error.hint).toBe('Check the network connection and try again.')
  expect(await pathExists(destination)).toBe(false)
})

test('completes a slow direct 200 download whose total duration exceeds the idle timeout', async () => {
  // Arrange
  const dir = await tempDir('download-slow')
  const destination = path.join(dir, 'archive.tar.zst')
  const chunks = [
    Buffer.from('one-'),
    Buffer.from('two-'),
    Buffer.from('three-'),
    Buffer.from('four'),
  ]
  const full = Buffer.concat(chunks)
  const origin = await startServer((_request, response) => {
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(full.length),
    })
    // Four chunks 60ms apart = ~240ms total (> 150ms idle timeout), each gap well under 150ms.
    let index = 0
    const tick = (): void => {
      const next = chunks[index++]
      if (next === undefined) {
        response.end()
        return
      }
      response.write(next)
      setTimeout(tick, 60)
    }
    tick()
  })
  const client = new GitHubClient({
    token: 'tok',
    apiUrl: origin,
    idleTimeoutMs: 150,
  })

  // Act
  const downloaded = await client.downloadAsset('you/my-apps', 7, destination)

  // Assert
  expect(downloaded).toEqual({
    size: full.length,
    sha256: createHash('sha256').update(full).digest('hex'),
  })
  expect(await readFile(destination)).toEqual(full)
})

test('keeps an existing file at destination untouched when download fails before opening it', async () => {
  // Arrange
  const dir = await tempDir('download-keep-existing')
  await mkdir(dir, { recursive: true })
  const destination = path.join(dir, 'existing.tar.zst')
  await writeFile(destination, 'keep-me')
  const origin = await startServer((_request, response) => {
    response.writeHead(500, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ message: 'Internal Server Error' }))
  })
  const client = new GitHubClient({ token: 'tok', apiUrl: origin })

  // Act
  const error = await pandaErrorOf(client.downloadAsset('you/my-apps', 9, destination))

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(await readFile(destination, 'utf8')).toBe('keep-me')
})

test('classifies createRelease 422 as CONFLICT only for duplicate tag_name, not unrelated validation errors', async () => {
  // Arrange
  let call = 0
  const origin = await startServer((_request, response) => {
    call++
    response.writeHead(422, { 'content-type': 'application/json' })
    if (call === 1) {
      response.end(
        JSON.stringify({
          message: 'Validation Failed',
          errors: [{ resource: 'Release', code: 'already_exists', field: 'tag_name' }],
        }),
      )
      return
    }
    response.end(
      JSON.stringify({
        message: 'Immutable releases prevent creating a release with this tag',
        errors: [{ resource: 'Release', code: 'custom', field: 'tag_name' }],
      }),
    )
  })
  const client = new GitHubClient({ token: 'tok', apiUrl: origin })

  // Act
  const duplicate = await pandaErrorOf(
    client.createRelease('you/my-apps', {
      tag: 'tableminus@1.0.0',
      name: 'tableminus 1.0.0',
      body: '',
    }),
  )
  const immutable = await pandaErrorOf(
    client.createRelease('you/my-apps', {
      tag: 'tableminus@1.0.0',
      name: 'tableminus 1.0.0',
      body: '',
    }),
  )

  // Assert
  expect(duplicate.code).toBe('CONFLICT')
  expect(immutable.code).toBe('GITHUB_ERROR')
  expect(immutable.message).toContain('Immutable releases')
})

test('ignores 422 "Reference does not exist" in deleteTag, but surfaces other 422 refusals', async () => {
  // Arrange
  let call = 0
  const origin = await startServer((_request, response) => {
    call++
    response.writeHead(422, { 'content-type': 'application/json' })
    if (call === 1) {
      response.end(JSON.stringify({ message: 'Reference does not exist' }))
      return
    }
    response.end(JSON.stringify({ message: 'Repository rule violations: tag is protected' }))
  })
  const client = new GitHubClient({ token: 'tok', apiUrl: origin })

  // Act
  await client.deleteTag('you/my-apps', 'tableminus@1.0.0')
  const refused = await pandaErrorOf(client.deleteTag('you/my-apps', 'tableminus@1.0.0'))

  // Assert
  expect(refused.code).toBe('GITHUB_ERROR')
  expect(refused.message).toBe(
    'GitHub refused to delete tag tableminus@1.0.0: Repository rule violations: tag is protected',
  )
})

test('reports HTTP 429 as a rate limit error', async () => {
  // Arrange
  const origin = await startServer((_request, response) => {
    response.writeHead(429, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ message: 'You have exceeded a secondary rate limit' }))
  })
  const client = new GitHubClient({ token: 'tok', apiUrl: origin })

  // Act
  const error = await pandaErrorOf(client.getUser())

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(error.message).toBe("GitHub's rate limit is used up.")
  expect(error.hint).toBe('Wait a few minutes and try again.')
})

test('handles 200, 404 and 409 responses in deleteFile', async () => {
  // Arrange
  let call = 0
  const origin = await startServer((_request, response) => {
    call++
    if (call === 1) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ commit: { sha: 'c1' } }))
      return
    }
    if (call === 2) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ message: 'Not Found' }))
      return
    }
    response.writeHead(409, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ message: 'packages/tableminus.json does not match sha' }))
  })
  const client = new GitHubClient({ token: 'tok', apiUrl: origin })

  // Act
  const deleted = await client.deleteFile('you/my-apps', 'packages/tableminus.json', {
    message: 'Unpublish tableminus',
    sha: 'sha1',
  })
  const missing = await client.deleteFile('you/my-apps', 'packages/tableminus.json', {
    message: 'Unpublish tableminus',
    sha: 'sha1',
  })
  const conflict = await pandaErrorOf(
    client.deleteFile('you/my-apps', 'packages/tableminus.json', {
      message: 'Unpublish tableminus',
      sha: 'stale',
    }),
  )

  // Assert
  expect(deleted).toBe(true)
  expect(missing).toBe(false)
  expect(conflict.code).toBe('CONFLICT')
})

test('completes an upload whose JSON answer trickles back within the idle window, and rejects invalid upload answers as GITHUB_ERROR', async () => {
  // Arrange
  let call = 0
  const origin = await startServer((request, response) => {
    call++
    request.resume()
    request.on('end', () => {
      if (call === 1) {
        response.writeHead(201, { 'content-type': 'application/json' })
        const parts = ['{"id":', '42,"name":', '"tableminus-1.0.0.tar.zst",', '"size":5}']
        let index = 0
        const sendPart = (): void => {
          if (index >= parts.length) {
            response.end()
            return
          }
          response.write(parts[index++]!)
          setTimeout(sendPart, 45)
        }
        sendPart()
        return
      }
      response.writeHead(201, { 'content-type': 'application/json' })
      response.end(call === 2 ? 'not-json' : JSON.stringify({ wrong: true }))
    })
  })
  const dir = await tempDir('upload-answer-')
  const file = path.join(dir, 'archive.tar.zst')
  await writeFile(file, 'hello')
  const client = new GitHubClient({ token: 'tok', uploadsUrl: origin, idleTimeoutMs: 120 })

  // Act
  const uploaded = await client.uploadAsset('you/my-apps', 1, {
    name: 'tableminus-1.0.0.tar.zst',
    file,
    size: 5,
  })
  const badJson = await pandaErrorOf(
    client.uploadAsset('you/my-apps', 1, { name: 'tableminus-1.0.0.tar.zst', file, size: 5 }),
  )
  const badShape = await pandaErrorOf(
    client.uploadAsset('you/my-apps', 1, { name: 'tableminus-1.0.0.tar.zst', file, size: 5 }),
  )

  // Assert
  expect(uploaded).toEqual({ id: 42, name: 'tableminus-1.0.0.tar.zst', size: 5 })
  expect(badJson.code).toBe('GITHUB_ERROR')
  expect(badJson.message).toBe('GitHub returned an invalid upload answer.')
  expect(badShape.code).toBe('GITHUB_ERROR')
  expect(badShape.message).toBe('GitHub returned an invalid upload answer.')
})

test('preserves the error message on 422 payloads with string or nullable errors entries', async () => {
  // Arrange
  const origin = await startServer((_request, response) => {
    response.writeHead(422, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        message: 'Validation Failed',
        errors: ['Tag is invalid', { resource: null, field: null, code: 'custom' }],
      }),
    )
  })
  const client = new GitHubClient({ token: 'tok', apiUrl: origin, idleTimeoutMs: 9_999_999_999 })

  // Act
  const error = await pandaErrorOf(
    client.createRelease('you/my-apps', {
      tag: 'tableminus@1.0.0',
      name: 'tableminus 1.0.0',
      body: '',
    }),
  )

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(error.message).toBe('GitHub refused to create Release tableminus@1.0.0: Validation Failed')
})

test('fetches files over 1 MB by their observed git blob SHA so bytes and SHA stay bound', async () => {
  // Arrange
  const seenPaths: string[] = []
  const origin = await startServer((request, response) => {
    seenPaths.push(request.url ?? '')
    if (request.url?.includes('/contents/')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ type: 'file', sha: 'deadbeef', content: '', encoding: 'none' }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end('{"schemaVersion":1}')
  })
  const client = new GitHubClient({ token: 'tok', apiUrl: origin })

  // Act
  const file = await client.getFile('you/my-apps', 'packages/tableminus.json')

  // Assert
  expect(file).toEqual({ text: '{"schemaVersion":1}', sha: 'deadbeef' })
  expect(seenPaths).toEqual([
    '/repos/you/my-apps/contents/packages/tableminus.json',
    '/repos/you/my-apps/git/blobs/deadbeef',
  ])
})

test('preserves an existing destination file when a download stalls mid-transfer', async () => {
  // Arrange
  const origin = await startServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '100' })
    response.write(Buffer.from('partial'))
  })
  const dir = await tempDir('download-preserve-')
  const destination = path.join(dir, 'existing.tar.zst')
  await writeFile(destination, 'keep-existing')
  const client = new GitHubClient({ token: 'tok', apiUrl: origin, idleTimeoutMs: 120 })

  // Act
  const error = await pandaErrorOf(client.downloadAsset('you/my-apps', 42, destination))

  // Assert
  expect(error.code).toBe('GITHUB_ERROR')
  expect(await readFile(destination, 'utf8')).toBe('keep-existing')
})

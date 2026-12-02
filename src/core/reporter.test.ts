import { expect, test } from 'vite-plus/test'

import { createHumanReporter, formatBytes } from './reporter.ts'

test('writes sizes with decimal units, as Finder and GitHub do', () => {
  // Arrange
  const sizes = [0, 999, 1000, 420_000, 106_900_000, 1_999_999_999, 2_147_483_648]

  // Act
  const written = sizes.map(formatBytes)

  // Assert
  expect(written).toEqual(['0 B', '999 B', '1.0 kB', '420.0 kB', '106.9 MB', '2.00 GB', '2.15 GB'])
})

test('prints one line per finished step and no progress bar when the output is not a terminal', () => {
  // Arrange
  const lines: string[] = []
  const reporter = createHumanReporter({ write: (text) => lines.push(text) }, {})

  // Act
  reporter.step('Installing rnote 1.0.0')
  const download = reporter.progress('Downloaded rnote-1.0.0-arm64.tar.zst', 106_900_000)
  download.update(50_000_000)
  download.finish()
  reporter.warn('/Users/you/.local/bin is not on your PATH')
  reporter.success('rnote 1.0.0 installed')

  // Assert
  expect(lines).toEqual([
    '🐼 Installing rnote 1.0.0\n',
    '   ✓ Downloaded rnote-1.0.0-arm64.tar.zst 106.9 MB\n',
    '   ! /Users/you/.local/bin is not on your PATH\n',
    '🎋 rnote 1.0.0 installed\n',
  ])
})

test('redraws a progress bar in place on a terminal and replaces it with the finished line', () => {
  // Arrange
  const chunks: string[] = []
  const reporter = createHumanReporter(
    { write: (text) => chunks.push(text), isTTY: true },
    { NO_COLOR: '1' },
  )

  // Act
  const upload = reporter.progress('Uploaded hello.tar.zst', 2000)
  upload.update(1000)
  upload.finish()

  // Assert
  expect(chunks).toEqual([
    '\r   ██████████░░░░░░░░░░  50% Uploaded hello.tar.zst 2.0 kB',
    '\r\u001B[2K',
    '   ✓ Uploaded hello.tar.zst 2.0 kB\n',
  ])
})

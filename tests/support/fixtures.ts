import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { onTestFinished } from 'vite-plus/test'

/**
 * Creates an empty folder that is removed when the running test ends.
 *
 * The path has its symlinks resolved (`/var` is a link to `/private/var` on macOS),
 * so tests can compare it with paths Pandabrew resolved.
 *
 * @param label - Shows up in the folder name, which helps when a test leaves it behind.
 * @returns Absolute path of the folder.
 */
export async function tempDir(label = 'test'): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), `pandabrew-${label}-`)))
  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

/** What {@link makeApp} writes into the bundle. */
export type AppOptions = {
  /** `CFBundleShortVersionString`; left out of the `Info.plist` when `undefined`. */
  version?: string | undefined
  /** `CFBundleIdentifier`. */
  bundleId?: string
  /** File name of the main executable. */
  executable?: string
  /** Content of the main executable; a shell script by default. */
  content?: string | Buffer
}

/**
 * Builds a minimal app bundle: an `Info.plist` and one main executable.
 *
 * Small enough for every test to make its own, real enough for `plutil`, `tar` and Finder.
 *
 * @param parent - Folder to create the bundle in.
 * @param name - Bundle name, such as `Hello.app`.
 * @param options - Version, bundle identifier and the main executable.
 * @returns Absolute path of the bundle.
 */
export async function makeApp(
  parent: string,
  name: string,
  options: AppOptions = {},
): Promise<string> {
  const executable = options.executable ?? 'hello'
  const version = 'version' in options ? options.version : '1.0.0'
  const app = path.join(parent, name)
  await mkdir(path.join(app, 'Contents', 'MacOS'), { recursive: true })
  await mkdir(path.join(app, 'Contents', 'Resources'), { recursive: true })

  const versionEntry =
    version === undefined
      ? ''
      : `  <key>CFBundleShortVersionString</key>\n  <string>${version}</string>\n`
  await writeFile(
    path.join(app, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>${executable}</string>
  <key>CFBundleIdentifier</key>
  <string>${options.bundleId ?? 'io.pandabrew.test.hello'}</string>
  <key>CFBundleName</key>
  <string>${name.replace(/\.app$/, '')}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
${versionEntry}</dict>
</plist>
`,
  )
  await makeBin(
    path.join(app, 'Contents', 'MacOS'),
    executable,
    options.content ?? '#!/bin/sh\necho "hello from the app"\n',
  )
  await writeFile(path.join(app, 'Contents', 'Resources', 'note.txt'), 'bamboo\n')
  return app
}

/**
 * Writes an executable file.
 *
 * @param parent - Folder to create the file in; created when missing.
 * @param name - File name, which is the command name of a Bin.
 * @param content - A shell script by default; pass bytes to fake a Mach-O header.
 * @returns Absolute path of the file.
 */
export async function makeBin(
  parent: string,
  name: string,
  content: string | Buffer = '#!/bin/sh\necho "hello from the bin"\n',
): Promise<string> {
  await mkdir(parent, { recursive: true })
  const file = path.join(parent, name)
  await writeFile(file, content)
  await chmod(file, 0o755)
  return file
}

/**
 * Builds the first bytes of a Mach-O executable.
 *
 * Only the header is real; that is all `readMachOArchs` looks at.
 *
 * @param archs - One architecture for a thin binary, two for a universal one.
 * @returns Bytes to pass to {@link makeBin} or {@link makeApp} as `content`.
 */
export function machOHeader(archs: ('arm64' | 'x64')[]): Buffer {
  const cpuType = { arm64: 0x0100000c, x64: 0x01000007 }
  const [first] = archs
  if (archs.length === 1 && first !== undefined) {
    const thin = Buffer.alloc(32)
    thin.writeUInt32LE(0xfeedfacf, 0)
    thin.writeInt32LE(cpuType[first], 4)
    return thin
  }
  const fat = Buffer.alloc(8 + archs.length * 20)
  fat.writeUInt32BE(0xcafebabe, 0)
  fat.writeUInt32BE(archs.length, 4)
  archs.forEach((arch, index) => fat.writeInt32BE(cpuType[arch], 8 + index * 20))
  return fat
}

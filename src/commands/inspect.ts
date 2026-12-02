import { z } from 'incur'

import { PandaError } from '../core/errors.ts'
import { formatBytes } from '../core/reporter.ts'
import { findOutdated } from '../features/install/install.ts'
import { artifactRef, assertPackageName, selectArtifact } from '../features/registry/manifest.ts'
import type { Arch, ArtifactRef, HostArch, Manifest } from '../features/registry/manifest.ts'
import { openRegistry, print, runCommand, table } from './runtime.ts'
import type { PandaCli } from './runtime.ts'

/** The Artifact of a Package that `search` and `info` call its latest. */
type LatestArtifact = ArtifactRef & {
  arch: Arch
  /** `false` when no Artifact of the Package runs on this Mac; then this is simply the one published last. */
  runsHere: boolean
  apps: string[]
  bins: string[]
}

/**
 * Finds the Artifact that `panda install <name>` would bring to this Mac.
 *
 * `search` and `info` show the same Artifact that `install`, `upgrade` and `outdated`
 * act on: the one published last that runs here. When none does, they show the one
 * published last and say that it does not run here.
 *
 * @param manifest - The Manifest of the Package.
 * @param host - This Mac's architecture.
 * @returns The Artifact, or `null` for a Manifest without any.
 */
function latestFor(manifest: Manifest, host: HostArch): LatestArtifact | null {
  const last = manifest.artifacts.at(-1)
  if (last === undefined) return null
  let chosen = last
  let runsHere = true
  try {
    chosen = selectArtifact(manifest, {}, host)
  } catch (error) {
    // Every Artifact is for the other architecture: show the last one, marked.
    if (!(error instanceof PandaError && error.code === 'ARCH_MISMATCH')) throw error
    runsHere = false
  }
  return {
    ...artifactRef(chosen.version, chosen.revision),
    arch: chosen.arch,
    runsHere,
    apps: chosen.apps,
    bins: chosen.bins,
  }
}

/** Writes an Artifact for a person, with its architecture when it does not run on this Mac. */
function describeLatest(latest: LatestArtifact | null): string {
  if (latest === null) return ''
  return latest.runsHere ? latest.artifact : `${latest.artifact} (${latest.arch} only)`
}

/**
 * Adds `panda list`, `search`, `info` and `outdated`.
 *
 * Called once by `createCli`. These commands only read: the Receipts of this Mac and
 * the Manifests of the Registry.
 *
 * @param cli - The root CLI.
 */
export function registerInspectCommands(cli: PandaCli): void {
  cli.command('list', {
    description: 'List the Packages installed on this Mac',
    aliases: ['ls'],
    run: (c) =>
      runCommand(c, async (runtime) => {
        const receipts = await runtime.receipts.list()
        const packages = receipts.map((receipt) => ({
          name: receipt.name,
          ...artifactRef(receipt.version, receipt.revision),
          apps: receipt.apps.map((app) => app.path),
          bins: receipt.bins.map((bin) => bin.path),
          registry: receipt.registry,
          installedAt: receipt.installedAt,
        }))

        print(
          runtime,
          packages.length === 0
            ? ['No Packages installed. Install one with `panda install <package>`.']
            : table(
                packages.map((entry) => [
                  entry.name,
                  entry.artifact,
                  [...entry.apps, ...entry.bins].join(', '),
                ]),
              ),
        )
        return { packages }
      }),
  })

  cli.command('search', {
    description: 'List the Packages in the Registry, optionally only those matching a word',
    args: z.object({ query: z.string().optional().describe('Part of a name or description') }),
    run: (c) =>
      runCommand(c, async (runtime) => {
        const registry = await openRegistry(runtime)
        const [{ manifests, problems }, receipts] = await Promise.all([
          registry.listManifests(),
          runtime.receipts.list(),
        ])
        const query = c.args.query?.toLowerCase()
        const packages = manifests
          .filter(
            (manifest) =>
              query === undefined ||
              manifest.name.includes(query) ||
              (manifest.description ?? '').toLowerCase().includes(query),
          )
          .map((manifest) => {
            const latest = latestFor(manifest, runtime.host)
            const receipt = receipts.find((candidate) => candidate.name === manifest.name)
            return {
              name: manifest.name,
              description: manifest.description ?? '',
              latest:
                latest === null
                  ? null
                  : {
                      ...artifactRef(latest.version, latest.revision),
                      arch: latest.arch,
                      runsHere: latest.runsHere,
                    },
              installed:
                receipt === undefined ? null : artifactRef(receipt.version, receipt.revision),
              shown: describeLatest(latest),
            }
          })

        for (const problem of problems) runtime.reporter.warn(problem.message)
        print(
          runtime,
          packages.length === 0
            ? [
                query === undefined
                  ? `${registry.repo} has no Packages yet. Publish one with \`panda publish <path>\`.`
                  : `No Package matches "${c.args.query}".`,
              ]
            : table(
                packages.map((entry) => [
                  entry.name,
                  entry.shown,
                  entry.installed === null ? '' : `installed ${entry.installed.artifact}`,
                  entry.description,
                ]),
              ),
        )
        return {
          registry: registry.repo,
          packages: packages.map(({ shown: _shown, ...entry }) => entry),
          problems,
        }
      }),
  })

  cli.command('info', {
    description:
      'Show a Package of the Registry: its description, contents and every published Artifact',
    args: z.object({ package: z.string().describe('Package name') }),
    run: (c) =>
      runCommand(c, async (runtime) => {
        const name = assertPackageName(c.args.package)
        const registry = await openRegistry(runtime)
        const manifest = await registry.readManifest(name)
        if (manifest === undefined) {
          throw new PandaError('PACKAGE_NOT_FOUND', `${registry.repo} has no Package "${name}".`, {
            hint: 'See what it has with `panda search`.',
          })
        }
        const receipt = await runtime.receipts.read(name)
        const latest = latestFor(manifest, runtime.host)
        const info = {
          name,
          description: manifest.description ?? '',
          registry: registry.repo,
          latest:
            latest === null
              ? null
              : {
                  ...artifactRef(latest.version, latest.revision),
                  arch: latest.arch,
                  runsHere: latest.runsHere,
                },
          installed: receipt === undefined ? null : artifactRef(receipt.version, receipt.revision),
          apps: latest?.apps ?? [],
          bins: latest?.bins ?? [],
          // Newest first: that is the one people look for.
          artifacts: manifest.artifacts.toReversed().map((artifact) => ({
            ...artifactRef(artifact.version, artifact.revision),
            arch: artifact.arch,
            size: artifact.asset.size,
            publishedAt: artifact.publishedAt,
          })),
        }

        print(runtime, [
          `${info.name} ${describeLatest(latest)}${info.description === '' ? '' : ` — ${info.description}`}`,
          ...table([
            ['Registry', info.registry],
            ['Installed', info.installed?.artifact ?? 'no'],
            ['Apps', info.apps.join(', ') || '—'],
            ['Bins', info.bins.join(', ') || '—'],
          ]),
          'Artifacts',
          ...table(
            info.artifacts.map((artifact) => [
              `  ${artifact.artifact}`,
              artifact.arch,
              formatBytes(artifact.size),
              artifact.publishedAt.slice(0, 10),
            ]),
          ),
        ])
        return info
      }),
  })

  cli.command('outdated', {
    description: 'List installed Packages for which the Registry has a newer Artifact',
    run: (c) =>
      runCommand(c, async (runtime) => {
        const registry = await openRegistry(runtime)
        const report = await findOutdated({
          registry,
          receipts: runtime.receipts,
          host: runtime.host,
        })

        for (const skipped of report.skipped)
          runtime.reporter.warn(`${skipped.name} skipped: ${skipped.reason}`)
        print(
          runtime,
          report.outdated.length === 0
            ? ['Everything is up to date.']
            : table(
                report.outdated.map((entry) => [
                  entry.name,
                  `${entry.installed.artifact} → ${entry.latest.artifact}`,
                ]),
              ),
        )
        if (report.outdated.length === 0) return report
        return c.ok(report, {
          cta: { commands: [{ command: 'upgrade', description: 'install the newer Artifacts' }] },
        })
      }),
  })
}

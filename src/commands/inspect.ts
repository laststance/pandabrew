import { z } from 'incur'

import { PandaError } from '../core/errors.ts'
import { formatBytes } from '../core/reporter.ts'
import { findOutdated } from '../features/install/install.ts'
import { assertPackageName, formatVersion } from '../features/registry/manifest.ts'
import { openRegistry, print, runCommand, table } from './runtime.ts'
import type { PandaCli } from './runtime.ts'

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
          version: formatVersion(receipt.version, receipt.revision),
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
                  entry.version,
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
            const latest = manifest.artifacts.at(-1)
            const receipt = receipts.find((candidate) => candidate.name === manifest.name)
            return {
              name: manifest.name,
              version: latest === undefined ? '' : formatVersion(latest.version, latest.revision),
              description: manifest.description ?? '',
              installed:
                receipt === undefined ? null : formatVersion(receipt.version, receipt.revision),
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
                  entry.version,
                  entry.installed === null ? '' : `installed ${entry.installed}`,
                  entry.description,
                ]),
              ),
        )
        return { registry: registry.repo, packages, problems }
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
        const latest = manifest.artifacts.at(-1)
        const info = {
          name,
          description: manifest.description ?? '',
          registry: registry.repo,
          latest: latest === undefined ? '' : formatVersion(latest.version, latest.revision),
          installed:
            receipt === undefined ? null : formatVersion(receipt.version, receipt.revision),
          apps: latest?.apps ?? [],
          bins: latest?.bins ?? [],
          // Newest first: that is the one people look for.
          artifacts: manifest.artifacts.toReversed().map((artifact) => ({
            version: formatVersion(artifact.version, artifact.revision),
            arch: artifact.arch,
            size: artifact.asset.size,
            publishedAt: artifact.publishedAt,
          })),
        }

        print(runtime, [
          `${info.name} ${info.latest}${info.description === '' ? '' : ` — ${info.description}`}`,
          ...table([
            ['Registry', info.registry],
            ['Installed', info.installed ?? 'no'],
            ['Apps', info.apps.join(', ') || '—'],
            ['Bins', info.bins.join(', ') || '—'],
          ]),
          'Artifacts',
          ...table(
            info.artifacts.map((artifact) => [
              `  ${artifact.version}`,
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
                  `${entry.installed} → ${entry.latest}`,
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

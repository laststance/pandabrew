import { Cli, z } from 'incur'

import { readConfig, writeConfig } from '../core/config.ts'
import { PandaError } from '../core/errors.ts'
import { parseRepoName } from '../features/registry/repo.ts'
import { connectGitHub, print, runCommand } from './runtime.ts'
import type { PandaCli } from './runtime.ts'

/** The README a new Registry starts with, so the repository explains itself on GitHub. */
function registryReadme(repo: string): string {
  return `# ${repo.split('/')[1]}

A [Pandabrew](https://pandabrew.laststance.io) Registry: the apps and tools I build myself, installable with one command.

- \`packages/<name>.json\` holds the Manifest of each Package.
- Releases hold the Artifacts, one Release per published build.

## Use it

\`\`\`sh
panda registry set ${repo}
panda search
panda install <package>
\`\`\`

\`panda publish\` writes this repository. Edit it by hand only if you know the Manifest format.
`
}

/**
 * Adds `panda registry set`, `init` and `show`.
 *
 * Called once by `createCli`. These commands decide which GitHub repository every other
 * command reads and writes.
 *
 * @param cli - The root CLI.
 */
export function registerRegistryCommands(cli: PandaCli): void {
  const registry = Cli.create('registry', {
    description: 'Choose the GitHub repository that serves as your Registry',
  })

  registry.command('set', {
    description: 'Register an existing GitHub repository as the Registry of this Mac',
    args: z.object({ repo: z.string().describe('GitHub repository, as owner/repo') }),
    examples: [
      { args: { repo: 'laststance/pandabrew-registry' }, description: 'Use a private repository' },
    ],
    run: (c) =>
      runCommand(c, async (runtime) => {
        const { owner, name } = parseRepoName(c.args.repo)
        const github = await connectGitHub(runtime)
        const repo = await github.getRepo(`${owner}/${name}`)
        if (repo === undefined) {
          throw new PandaError(
            'REGISTRY_NOT_FOUND',
            `${owner}/${name} does not exist, or the token cannot see it.`,
            {
              hint: `Create it with \`panda registry init ${owner}/${name}\`.`,
            },
          )
        }
        await writeConfig(runtime.paths, {
          ...(await readConfig(runtime.paths)),
          registry: repo.fullName,
        })

        runtime.reporter.success(`Registry set to ${repo.fullName}`)
        if (!repo.private)
          runtime.reporter.warn(`${repo.fullName} is public: anyone can download its Artifacts`)
        if (!repo.canPush)
          runtime.reporter.note('The token can read but not write: you can install, not publish')
        return c.ok(
          { registry: repo.fullName, private: repo.private, canPublish: repo.canPush },
          { cta: { commands: [{ command: 'search', description: 'see the Packages it holds' }] } },
        )
      }),
  })

  registry.command('init', {
    description: 'Create a private GitHub repository and register it as the Registry of this Mac',
    args: z.object({ repo: z.string().describe('GitHub repository to create, as owner/repo') }),
    examples: [{ args: { repo: 'laststance/pandabrew-registry' } }],
    run: (c) =>
      runCommand(c, async (runtime) => {
        const { owner, name } = parseRepoName(c.args.repo)
        const github = await connectGitHub(runtime)
        if ((await github.getRepo(`${owner}/${name}`)) !== undefined) {
          throw new PandaError('CONFLICT', `${owner}/${name} already exists.`, {
            hint: `Register it with \`panda registry set ${owner}/${name}\`.`,
          })
        }
        const repo = await github.createRepo(
          owner,
          name,
          'Pandabrew Registry: my own apps and tools',
        )
        // The README is a courtesy; a Registry without it works the same.
        try {
          const readme = await github.getFile(repo.fullName, 'README.md')
          await github.putFile(repo.fullName, 'README.md', {
            text: registryReadme(repo.fullName),
            message: 'Describe the Registry',
            sha: readme?.sha,
          })
        } catch (error) {
          if (!(error instanceof PandaError)) throw error
          runtime.reporter.warn(`The README could not be written: ${error.message}`)
        }
        await writeConfig(runtime.paths, {
          ...(await readConfig(runtime.paths)),
          registry: repo.fullName,
        })

        runtime.reporter.success(`Created ${repo.fullName} (private) and set it as the Registry`)
        return c.ok(
          {
            registry: repo.fullName,
            private: repo.private,
            canPublish: repo.canPush,
            created: true,
          },
          {
            cta: {
              commands: [
                {
                  command: 'publish <path-to-your.app>',
                  description: 'publish your first Package',
                },
              ],
            },
          },
        )
      }),
  })

  registry.command('show', {
    description: 'Show the Registry registered on this Mac',
    run: (c) =>
      runCommand(c, async (runtime) => {
        const { registry: repo } = await readConfig(runtime.paths)
        print(runtime, [
          repo ?? 'No Registry is registered. Run `panda registry set <owner/repo>`.',
        ])
        return { registry: repo ?? null }
      }),
  })

  cli.command(registry)
}

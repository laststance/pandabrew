import type { Metadata } from 'next'
import Link from 'next/link'

import { buttonVariants } from '@/components/ui/button'
import { appDescription, gitConfig, installCommands } from '@/lib/shared'
import { cn } from '@/lib/utils'

import { BambooSteps } from './_components/bamboo-steps'
import { InstallCommand } from './_components/install-command'
import { Mug } from './_components/mug'
import { Terminal } from './_components/terminal'

export const metadata: Metadata = {
  description: appDescription,
  alternates: { canonical: '/' },
}

/** What the CLI prints when a build is published and then installed elsewhere. The Registry and the Package are made up. */
const SESSION = [
  { kind: 'command', text: 'panda publish release/mac-arm64/TableMinus.app' },
  { kind: 'output', text: '🐼 Publishing tableminus 1.0.0 to you/my-apps' },
  { kind: 'output', text: '   ✓ Packed TableMinus.app 293.2 MB' },
  { kind: 'output', text: '   ✓ Uploaded tableminus-1.0.0-arm64.tar.zst 106.9 MB' },
  { kind: 'output', text: '🎋 tableminus 1.0.0 published' },
  { kind: 'output', text: '' },
  { kind: 'remark', text: 'later, on your other Mac' },
  { kind: 'command', text: 'panda install tableminus' },
  { kind: 'output', text: '🐼 Installing tableminus 1.0.0' },
  { kind: 'output', text: '   ✓ Downloaded tableminus-1.0.0-arm64.tar.zst 106.9 MB' },
  { kind: 'output', text: '   ✓ /Applications/TableMinus.app' },
  { kind: 'output', text: '🎋 tableminus 1.0.0 installed' },
] as const

const STEPS = [
  {
    title: 'Build',
    body: 'Use whatever builds your app. Pandabrew has no build recipes: it takes what is finished.',
    note: 'Your own build',
    command: 'pnpm package',
  },
  {
    title: 'Publish',
    body: 'The build is packed, uploaded to a Release of your Registry and recorded in its Manifest.',
    note: 'On the Mac that built it',
    command: 'panda publish release/mac-arm64/TableMinus.app',
  },
  {
    title: 'Install',
    body: 'The download is checked against its checksum and the app lands in /Applications. Next time: panda upgrade.',
    note: 'On every other Mac',
    command: 'panda install tableminus',
  },
]

/** What sets Pandabrew apart, each as a claim and the fact behind it. */
const FACTS = [
  {
    claim: 'Apps and command-line tools alike',
    fact: 'An .app goes to /Applications, an executable onto your PATH. Both are simply Packages; there are no casks.',
  },
  {
    claim: 'Private by default',
    fact: 'The Registry is a GitHub repository you own. Pandabrew reaches it with the GitHub login you already have.',
  },
  {
    claim: 'Nothing to host',
    fact: 'Manifests live in git and builds in GitHub Releases, up to 2 GB each. There is no server of your own to run.',
  },
  {
    claim: 'Careful with what is yours',
    fact: 'It asks before replacing anything it did not install, and what it replaces goes to the Trash. A running app is quit and opened again.',
  },
  {
    claim: 'Every build stays installable',
    fact: 'Publish the same version twice and the second becomes 1.0.0_1. Any earlier build is one install away.',
  },
  {
    claim: 'Made for agents too',
    fact: 'Every command answers in JSON, and panda skills add teaches your coding agent the commands.',
  },
]

/** The shape of a Registry repository, as shown in the anatomy section. */
const REGISTRY_TREE = `you/my-apps                         private repository
├── packages/
│   ├── tableminus.json             Manifest: versions, checksums
│   ├── notes-pro-max-ultra.json
│   ├── myfinalcut.json
│   └── notez.json
└── Releases
    ├── tableminus@1.0.0_1          tableminus-1.0.0_1-arm64.tar.zst
    ├── tableminus@1.0.0            tableminus-1.0.0-arm64.tar.zst
    ├── notes-pro-max-ultra@3.1.0   notes-pro-max-ultra-3.1.0-arm64.tar.zst
    ├── myfinalcut@10.8.1_2         myfinalcut-10.8.1_2-arm64.tar.zst
    └── notez@0.1.0                 notez-0.1.0-arm64.tar.zst`

export default function HomePage() {
  return (
    <main className="flex flex-1 flex-col overflow-x-clip">
      <section className="mx-auto grid w-full max-w-6xl grid-cols-1 items-center gap-x-12 gap-y-16 px-6 pt-14 pb-20 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] lg:pt-24 lg:pb-28">
        <div>
          <h1 className="text-[clamp(2.5rem,6.2vw,4.5rem)] leading-[1.04] font-black tracking-[-0.02em]">
            Homebrew for the apps you build yourself.
          </h1>
          <p className="mt-6 max-w-[46ch] text-lg text-muted-foreground">
            Publish a build to your own private GitHub repository. Install it on every Mac you own
            with one command.
          </p>
          <div className="mt-9">
            <InstallCommand commands={installCommands} />
          </div>
          <p className="mt-5 text-sm text-muted-foreground">
            macOS only.{' '}
            <Link
              href="/docs"
              className="font-bold text-bamboo-deep underline decoration-2 underline-offset-4 hover:decoration-bamboo"
            >
              Read the getting started guide
            </Link>
          </p>
        </div>

        <Terminal title="panda" lines={[...SESSION]}>
          <Mug className="absolute -top-16 -right-3 z-10 size-32 rotate-6 sm:-top-20 sm:-right-4 sm:size-40 xl:-right-8" />
        </Terminal>
      </section>

      <section aria-labelledby="steps" className="mx-auto w-full max-w-6xl px-6 pb-24">
        <h2
          id="steps"
          className="mb-10 max-w-[20ch] text-3xl font-black tracking-tight sm:text-4xl"
        >
          From a build folder to every Mac.
        </h2>
        <BambooSteps steps={STEPS} />
      </section>

      <section aria-labelledby="facts" className="border-y bg-muted/60">
        <div className="mx-auto grid w-full max-w-6xl grid-cols-1 gap-x-16 gap-y-10 px-6 py-20 lg:grid-cols-[minmax(0,0.8fr)_minmax(0,2fr)]">
          <h2 id="facts" className="text-3xl font-black tracking-tight sm:text-4xl">
            A package manager for an audience of one.
          </h2>
          <dl className="grid gap-x-12 gap-y-9 sm:grid-cols-2">
            {FACTS.map((entry) => (
              <div key={entry.claim}>
                <dt className="text-lg font-black tracking-tight">{entry.claim}</dt>
                <dd className="mt-1.5 text-muted-foreground">{entry.fact}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <section
        aria-labelledby="anatomy"
        className="mx-auto grid w-full max-w-6xl grid-cols-1 items-start gap-x-16 gap-y-8 px-6 py-24 lg:grid-cols-[minmax(0,0.8fr)_minmax(0,2fr)]"
      >
        <div>
          <h2 id="anatomy" className="text-3xl font-black tracking-tight sm:text-4xl">
            Your Registry is just a repository.
          </h2>
          <p className="mt-4 text-muted-foreground">
            One JSON file per Package, one Release per build. You can read it, back it up and delete
            from it like any other repository.
          </p>
          <Link
            href="/docs/registry"
            className="mt-5 inline-block font-bold text-bamboo-deep underline decoration-2 underline-offset-4 hover:decoration-bamboo"
          >
            How the Registry works
          </Link>
        </div>
        <pre className="overflow-x-auto rounded-2xl border bg-card p-6 font-mono text-[0.85rem] leading-7">
          {REGISTRY_TREE}
        </pre>
      </section>

      <section aria-labelledby="start" className="bg-bamboo text-bamboo-ink">
        <div className="mx-auto flex w-full max-w-6xl flex-col items-start gap-8 px-6 py-20 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <h2
              id="start"
              className="text-4xl leading-[1.05] font-black tracking-[-0.02em] sm:text-5xl"
            >
              Put the kettle on.
            </h2>
            <p className="mt-4 max-w-[44ch] text-lg text-bamboo-ink/85">
              Install the CLI, create your Registry with{' '}
              <code className="font-mono font-bold">panda registry init</code>, and publish your
              first build.
            </p>
          </div>
          <div className="flex w-full max-w-xl flex-col gap-4">
            <InstallCommand commands={installCommands} tone="field" />
            <Link
              href="/docs"
              className={cn(
                buttonVariants({ size: 'lg' }),
                'h-11 self-start rounded-full bg-bamboo-ink px-6 text-base font-bold text-white hover:bg-bamboo-ink/85',
              )}
            >
              Get started
            </Link>
          </div>
        </div>
      </section>

      <footer className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-4 px-6 py-8 text-sm text-muted-foreground">
        <p>MIT License. Made by Laststance.io.</p>
        <nav aria-label="Footer" className="flex gap-6">
          <Link href="/docs" className="hover:text-foreground">
            Docs
          </Link>
          <a
            href={`https://github.com/${gitConfig.user}/${gitConfig.repo}`}
            className="hover:text-foreground"
          >
            GitHub
          </a>
          <a href="https://www.npmjs.com/package/pandabrew" className="hover:text-foreground">
            npm
          </a>
        </nav>
      </footer>
    </main>
  )
}

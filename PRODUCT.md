# Product

<!-- impeccable:product-schema 1 -->

> Written by the agent from the owner's brief and the design interview of 2026-12-02. The owner was not
> available for the product interview, so every statement marked _(inferred)_ is the agent's reading of the
> brief, not a confirmed answer.

## Platform

web

## Stack

Delegated and approved in the design interview: Next.js 16 App Router, Fumadocs (Base UI), Tailwind CSS 4,
shadcn/ui, deployed on Vercel (team `laststance`) at pandabrew.laststance.io. The site lives in `website/`.

## Users

A developer on macOS who builds apps and command-line tools for their own use, often with the help of an AI
agent, and wants them on every Mac they own without sending them through a public channel. They know Homebrew
and GitHub. _(inferred)_ They arrive from the README or a link, want to know in a minute whether this fits,
and then want the install command.

## Product Purpose

Pandabrew installs software its user built themselves from a private GitHub repository the user registers,
with one command, the way Homebrew does for public software. Success: `panda publish` after a build, and
`panda install <name>` or `panda upgrade` on any other Mac.

## Positioning

The Registry is the user's own private GitHub repository: Manifests in git, Artifacts in Releases. There is
nothing to host and no build recipe to write; Pandabrew publishes what was already built. Apps and
command-line tools are the same kind of Package (no casks).

## Operating Context

The terminal, beside a build that just finished. GitHub, through the user's existing `gh` login. macOS only.
Coding agents use the same CLI through `--json`, skills and MCP.

## Capabilities and Constraints

- Commands: `registry set|init|show`, `publish`, `unpublish`, `install`, `upgrade`, `uninstall`, `list`, `search`, `info`,
  `outdated`, `doctor`.
- Vocabulary is fixed in `GLOSSARY.md`: Registry, Package, App, Bin, Manifest, Artifact, Version, Revision,
  Publish, Install, Receipt. No Formula, Cask, Tap or Bottle.
- macOS only; an Artifact records its architecture.
- Two ways to install: `curl -fsSL https://pandabrew.laststance.io/install.sh | bash`, and `npm install -g pandabrew`.
- Documentation is in English.

## Brand Commitments

- Name: Pandabrew. Commands: `panda`, alias `pandabrew`.
- Logo: the panda mug (`assets/logo.svg`), a panda-faced mug of green tea with three bamboo leaves for steam.
- Tone pinned by the owner: black and white with bamboo green as the accent, round and kawaii, light and dark.
- The CLI's own voice: a panda emoji opens a step, a bamboo emoji closes it.

## Evidence on Hand

- Real terminal output of `panda publish`, `install`, `list` and `search`, captured from the working CLI.
- A real Registry (`ryota-murakami/pandabrew-registry`); it is private, so the site shows its shape with made-up Packages, not its content.
- No users other than the owner, no testimonials, no benchmarks against other tools: none may be invented.

## Product Principles

1. Publish what was built; never build.
2. Ask before touching anything Pandabrew did not put there; what is replaced goes to the Trash.
3. The user's GitHub repository is the only server.
4. Plain words over package-manager jargon.
5. A person and an agent get the same commands and the same answers.

## Accessibility & Inclusion

WCAG 2.2 AA contrast, full keyboard use, and `prefers-reduced-motion` respected. _(inferred as the default bar)_

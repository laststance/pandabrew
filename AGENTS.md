# Pandabrew: notes for coding agents

Pandabrew is a macOS CLI (`panda`) that installs a user's own builds from a private GitHub repository, plus its website. `README.md` says what it does, `GLOSSARY.md` fixes the vocabulary, `docs/adr/` records the decisions.

## Commands

- `pnpm install`
- `pnpm test`: all tests (Vitest through Vite+). macOS only: they use `plutil`, `/usr/bin/tar` and `xattr`.
- `pnpm lint`: `vp check` (format, lint, type-aware checks) and `fallow` (unused code, complexity). `pnpm fix` formats.
- `pnpm typecheck`: `tsc` for the CLI and the site.
- `pnpm build`: the npm bundle (`dist/`). `pnpm build:binary`: the standalone binaries (`dist-bin/`, needs Bun).
- `pnpm site` / `pnpm site:build`: the website in `website/`.
- The end-to-end tests run against a build with `PANDA_BIN=dist/bin.mjs` or `PANDA_BIN=dist-bin/panda-darwin-arm64`.
- `pnpm exec vp hooks enable` installs the pre-commit hook (`vp staged`) in your clone. It writes to the clone's git config, so it is not run for you.

## Layout

- `src/bin.ts`, `src/cli.ts`, `src/commands/`: the command line. Only these import `incur` (ADR 0002).
- `src/features/<feature>/`: `registry` (GitHub client, Manifest, token), `artifact` (archive, digest, Mach-O, Info.plist), `install` (install, upgrade, uninstall, Receipts, macOS side effects), `publish` (publish, unpublish), `self-update` (updating Pandabrew: `panda update`, and once a day during `panda upgrade`). Features must run on Node.js and on Bun.
- `src/core/`: shared by every feature: errors, paths, settings, reporting, prompting.
- `tests/`: use-case tests against a fake GitHub (`tests/support/fake-github.ts`) with real files in temporary folders, and end-to-end tests that spawn the CLI. Unit tests sit beside their module (`*.test.ts`).
- `website/`: Next.js, Fumadocs, Tailwind, shadcn/ui. Docs are `website/content/docs/*.mdx`. `website/public/install.sh` is the install script and is attached to every release.
- The logo is one drawing in four files: `assets/logo.svg` (shown by the README), `website/public/logo.svg` (the site header), `website/app/icon.svg` (the favicon) and, inline so that its leaves can sway, `website/app/(home)/_components/mug.tsx`. `website/app/opengraph-image.png` is a picture of it. Change them together.

## Testing

- Use `test`, not `it`. Mark the three parts with `// Arrange`, `// Act`, `// Assert`. Hard-code expected values.
- Name a test after the behavior a user would miss if it broke.
- Never point a test at the real `/Applications`, `~/.local/bin` or GitHub: use `createWorld()`.

## Rules that are easy to break

- Use the words of `GLOSSARY.md`. No Formula, Cask, Tap or Bottle.
- Examples a user can see (README, docs, site, `--help`, error hints) name made-up Packages: `tableminus` first, then `notes-pro-max-ultra`, `myfinalcut` and `notez`. Never name an app from the owner's own Registry there.
- Pandabrew never builds a Package and never clones a Registry (ADR 0003).
- The Manifest is written last in a Publish and updated or deleted first in `panda unpublish`; `install` must never see a half-published Artifact or a deleted Release.
- Nothing Pandabrew did not install is replaced without the user's yes or `--force`, and what is replaced goes to the Trash, not away.
- A path in the Bin folder is Pandabrew's only while it still is the link Pandabrew made (`isOwnLink`); a Receipt that names it is not enough.
- An App that is being replaced waits in `~/.config/.pandabrew/replaced`, never in the work folder: no cleanup may be able to delete it.
- Every result that names an Artifact carries `version`, `revision` and `artifact` (`artifactRef`). Release tags are `<name>@<version>[_<revision>]`.
- Feature code throws `PandaError` with a code and, where the user can do something, a hint. It never prints: it reports through `Reporter`.
- The npm package has no runtime dependencies: everything is bundled, so dependencies stay in `devDependencies`.
- Do not use multi-threaded zstd (`ZSTD_c_nbWorkers`): Node 24 and Bun 1.4 fail on large inputs.
- New dependencies must be at least 7 days old (`minimumReleaseAge` in `pnpm-workspace.yaml`); do not lower it.
- `incur` is 0.x and pinned. Upgrade it on purpose and run the end-to-end tests against both builds.
- The site's look is defined in `DESIGN.md`, its product facts in `PRODUCT.md`. Next.js 16 differs from older versions: read `website/node_modules/next/dist/docs/` before changing framework code.

## CI

- `lint`, `typecheck`, `build` and `test` in `.github/workflows/` run on every pull request to `main` and on `main` itself.
- `build` makes the npm bundle and the standalone binary, runs the end-to-end tests against each, and builds the site.
- `test` and the CLI job of `build` need macOS runners; `test` runs on Node.js 24 and 26. When GitHub has no runner free, a job is cancelled with "The job was not acquired by Runner": no test ran. Rerun it with `gh run rerun <run-id> --failed`. A job that ran and failed is a real failure.

## Releasing

1. Set `version` in `package.json`, add the section to `CHANGELOG.md`, and merge with a commit whose subject starts with `release vX.Y.Z`.
2. `.github/workflows/release.yml` tags the commit, publishes to npm through Trusted Publishing and creates the GitHub Release as a draft. Its second job attaches the binaries, `SHA256SUMS` and `install.sh` and only then publishes the Release, so `install.sh` never meets a Release without binaries.
3. The site deploys from `main` through Vercel.

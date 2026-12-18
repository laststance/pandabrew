<p align="center">
  <img src="assets/logo.svg" alt="" width="160" height="160">
</p>

<h1 align="center">Pandabrew</h1>

<p align="center">
  Homebrew for the apps you build yourself.<br>
  Publish a build to your own private GitHub repository. Install it on every Mac you own with one command.
</p>

<p align="center">
  <a href="https://pandabrew.laststance.io">Website</a> ·
  <a href="https://pandabrew.laststance.io/docs">Docs</a> ·
  <a href="https://www.npmjs.com/package/pandabrew">npm</a>
</p>

```console
$ panda publish release/mac-arm64/TableMinus.app
🐼 Publishing tableminus 1.0.0 to you/my-apps
   ✓ Packed TableMinus.app 293.2 MB
   ✓ Uploaded tableminus-1.0.0-arm64.tar.zst 106.9 MB
🎋 tableminus 1.0.0 published

# later, on your other Mac
$ panda install tableminus
🐼 Installing tableminus 1.0.0
   ✓ Downloaded tableminus-1.0.0-arm64.tar.zst 106.9 MB
   ✓ /Applications/TableMinus.app
🎋 tableminus 1.0.0 installed
```

## Install

macOS only. With the install script, which needs nothing else:

```sh
curl -fsSL https://pandabrew.laststance.io/install.sh | bash
```

Or with npm (Node.js 24 or later):

```sh
npm install -g pandabrew
```

Both give you `panda`; `pandabrew` is the same command under a longer name. The script puts a standalone binary into `~/.local/bin`; update it later with `panda upgrade` (or `panda --update` to update only Pandabrew).

## Quick start

```sh
gh auth login                          # Pandabrew uses the GitHub CLI's token
panda registry init you/my-apps        # create your private Registry (once)
panda publish path/to/Your.app         # after a build
panda install your                     # on any other Mac, after `panda registry set you/my-apps`
panda upgrade                          # later, to get newer builds
```

## What it does

- **Apps and command-line tools alike.** An `.app` goes to `/Applications`, an executable onto your `PATH`. Both are Packages; there are no casks.
- **Private by default.** The Registry is a GitHub repository you own: a Manifest per Package in git, one Release per build.
- **Nothing to build or host.** Pandabrew publishes what you already built and needs no server of its own.
- **Careful with what is yours.** It asks before replacing anything it did not install, and what it replaces goes to the Trash.
- **Every build stays installable.** Publishing a version again makes it `1.0.0_1`; `panda install name@1.0.0_1` brings exactly that build back.
- **Made for agents too.** Every command answers with `--json`, and `panda skills add` teaches your coding agent the commands.

## Commands

| Command                                       | What it does                                                             |
| --------------------------------------------- | ------------------------------------------------------------------------ |
| `panda registry set\|init\|show`              | Choose the repository that is your Registry                              |
| `panda publish <path...>`                     | Publish Apps and Bins as a new Artifact                                  |
| `panda unpublish <package[@artifact]>...`     | Remove Packages or specific Artifacts from the Registry                  |
| `panda install <package[@version]>...`        | Install Packages                                                         |
| `panda upgrade [package...]`                  | Update Pandabrew and move installed Packages to the build published last |
| `panda uninstall <package>...`                | Remove Packages; Apps go to the Trash                                    |
| `panda list` · `search` · `info` · `outdated` | Look at what is installed and what the Registry has                      |
| `panda doctor`                                | Check the token, the Registry and the install folders                    |

The [docs](https://pandabrew.laststance.io/docs) cover each of them.

## Development

```sh
pnpm install
pnpm dev -- --help     # run the CLI from source
pnpm test              # unit, use-case and end-to-end tests (macOS)
pnpm lint              # format, lint, type-aware checks, unused code
pnpm typecheck
pnpm build             # the npm bundle in dist/
pnpm build:binary      # the standalone binaries in dist-bin/ (needs Bun)
pnpm site              # the website on http://localhost:3000
```

`GLOSSARY.md` defines the words used in the code and the docs, `docs/adr/` records the decisions behind the design, `CHANGELOG.md` lists what each release changed, and `AGENTS.md` has the rules for contributors and coding agents.

## License

MIT

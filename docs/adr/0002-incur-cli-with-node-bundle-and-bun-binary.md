# The CLI is built on incur and ships as a Node bundle and a Bun binary

`panda` is defined with incur (wevm), and one source tree ships two ways: a bundle for Node 24+ on npm, and a standalone executable compiled with Bun for `install.sh`, so a Mac without Node can still install it. incur gives `--json` output, shell completions, agent skills and `--update` for free; it is still 0.x, so its version is pinned and only `src/cli.ts` and `src/commands/` import it. Every other module must run unchanged on both Node and Bun.

## Considered Options

- **citty or commander with hand-written output handling**: stable APIs, but the structured output, completions and agent integration would be ours to build and keep in step.
- **One distribution only**: npm alone needs Node on every Mac; the Bun binary alone is 90 MB (42 MB gzipped) for users who already have Node.
- **incur's generated `install.sh`**: it requires building all eight Linux, Windows and macOS targets; Pandabrew is macOS only, so `install.sh` is written by hand.

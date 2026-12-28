# Changelog

## 0.4.0

`panda update` and `panda upgrade` work as `brew update` and `brew upgrade` do.

- `panda update` (alias `up`) updates Pandabrew itself and says how many installed Packages are outdated. It changes no Package.
- The `--update` option is gone. Use `panda update`. To get this version from an earlier one, run `panda --update` or `panda upgrade` once.
- `panda upgrade` upgrades Packages. It updates Pandabrew first only when the last check is more than 24 hours old, now also when you name Packages. `PANDABREW_NO_SELF_UPDATE=1` still turns this off.
- In a terminal, `panda upgrade` without names lists what it would upgrade and asks once. `--yes` (`-y`) skips the question; a script is not asked.
- When Pandabrew cannot be updated during `panda upgrade`, you get a warning and the exit code is about the Packages only. Before, the command exited with 1.
- In `--json`, `panda upgrade` has `self` only when it looked for a newer Pandabrew.

## 0.3.0

Pandabrew keeps its files in `~/.config/.pandabrew` and adds nothing to your home folder itself.

- Settings, Receipts and the files of Bins are now in `~/.config/.pandabrew` instead of `~/.pandabrew`. `PANDABREW_HOME` still chooses another folder.
- An existing `~/.pandabrew` is not moved. To keep using it where it is, set `PANDABREW_HOME=~/.pandabrew`. To start over in the new folder, run `panda registry set <owner/repo>` and install your Packages again with `panda install <package> --force`.

## 0.2.0

Pandabrew updates itself during `panda upgrade` and can remove published Artifacts with `panda unpublish`.

- `panda upgrade` now updates Pandabrew itself before upgrading installed Packages. Standalone binaries verify their SHA-256 checksum and replace themselves atomically; global npm, pnpm and Bun installs run the matching package manager. Set `PANDABREW_NO_SELF_UPDATE=1` to skip the self-update, or pass Package names (`panda upgrade <pkg>`) to upgrade only those Packages.
- `panda unpublish` removes one Artifact (`<name>@<version>` or `<name>@<version>_<revision>`) or a whole Package from your Registry, updating or removing the Manifest before deleting Releases and git tags. Supports `--dry-run`, `--force` and `--json`.
- Concurrent `panda publish` runs for the same Version now land on distinct Revisions instead of racing over the same Release tag or deleting an in-flight upload.
- Uploads and downloads abort if a transfer stalls past the idle timeout (`PANDABREW_IDLE_TIMEOUT_MS`, default 60 seconds) instead of hanging indefinitely.
- Updated the Pandabrew logo across the README and website, and brought the documentation up to date.

## 0.1.1

The first release published from CI.

- `panda install` and `upgrade` no longer fail now and then with "The archive could not be processed" after the App was unpacked. `tar` stops reading at the end of the archive, and writing the padding after it to a `tar` that had already exited counted as a failure.
- The npm package is published through Trusted Publishing, with provenance, instead of by hand.
- The standalone binaries, `SHA256SUMS` and `install.sh` are attached to a GitHub Release from this version on, so `curl -fsSL https://pandabrew.laststance.io/install.sh | bash` and `panda --update` work. 0.1.0 is on npm only.
- The release workflow passes the version to release-it when the version is already on npm. Before, it tagged a repository with no tags as `v0.0.0`.

## 0.1.0

The first release.

- `panda registry set`, `init` and `show` choose the private GitHub repository that serves as your Registry.
- `panda publish` packs locally built Apps and Bins into one Artifact, uploads it to a GitHub Release and records it in the Package's Manifest. Publishing a Version again raises its Revision (`1.0.0_1`); unchanged content is not published twice.
- `panda install`, `upgrade` and `uninstall` put Apps into `/Applications` and Bins onto your `PATH`, verify every download against its checksum, ask before replacing anything Pandabrew did not install, quit and reopen a running App, and move what they replace to the Trash.
- `panda list`, `search`, `info`, `outdated` and `doctor` show what is installed, what the Registry holds, and whether the setup works.
- Every command answers with `--json`; `panda skills add` and `panda mcp add` connect coding agents.
- Two ways to install the CLI: `npm install -g pandabrew`, and a standalone binary through `install.sh` that updates itself with `panda --update`.

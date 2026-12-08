# Changelog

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

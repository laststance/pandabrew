# Artifacts live in GitHub Releases, Manifests in git

A Registry is a GitHub repository, but an Artifact is never committed to it: `panda publish` uploads the Artifact as a GitHub Releases asset and commits only the Manifest. GitHub rejects a push that contains a file over 100 MiB, and one Electron app already exceeds that (Rnote.app holds a 197 MB framework binary and is 120 MB zipped), while a Releases asset may be up to 2 GiB with no limit on total size or bandwidth.

## Considered Options

- **Git LFS**: keeps "publish is a commit" literally true, but storage and bandwidth are metered beyond the free quota, and every rebuild adds a full copy.
- **Compressing below the limit and committing**: a `tar.xz` of Rnote is 83 MB, close to the limit, and each publish would grow the repository's history by that much.

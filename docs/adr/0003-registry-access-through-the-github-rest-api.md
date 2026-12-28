# The Registry is read and written through the GitHub REST API only

Pandabrew never clones a Registry. It reads Manifests with the repository contents API, commits a Manifest with one `PUT`, and moves Artifacts through the Releases API, so the user needs a GitHub token and nothing else: no git, no local checkout to keep in step, no merge conflicts on a second Mac. A publish therefore costs a few HTTP requests instead of a clone, and writing the Manifest last is the single point at which an Artifact becomes visible to `panda install`.

## Consequences

- Every command that reads the Registry needs the network; there is no offline copy. `panda update` updates Pandabrew itself; it has no Registry data to refresh.
- Listing every Package costs one request per Manifest, which is fine for a personal Registry and would need an index file for a large one.

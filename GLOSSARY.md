# Pandabrew

Pandabrew installs software that its user built themselves, from a private GitHub repository the user registers. It exists so that locally built apps and tools can be put on any of the user's Macs with one command, the way Homebrew does for public software.

## Language

**Registry**:
The GitHub repository a user registers with Pandabrew as the one source of their **Packages**.
_Avoid_: Tap, repo, store, index

**Package**:
A named unit of software that can be installed from a **Registry**, such as `tableminus`. It holds any number of **Apps** and **Bins**; there is no separate kind of **Package** for GUI software.
_Avoid_: Formula, Cask, tool, bundle

**App**:
A macOS application bundle (`.app`) inside a **Package**.
_Avoid_: Cask, GUI package

**Bin**:
A command-line executable inside a **Package**, run by its name from a shell.
_Avoid_: Formula, CLI package, tool

**Manifest**:
The file in a **Registry** that describes one **Package**.
_Avoid_: Formula, definition file, spec, recipe

**Artifact**:
An archive of the already built files of a **Package**, as they are placed on a Mac. Each one carries a **Version** and a **Revision**.
_Avoid_: Bottle, binary, build, tarball

**Version**:
The number its author gave the software inside an **Artifact**, such as `1.0.0`.
_Avoid_: Release, tag

**Revision**:
A counter that tells apart **Artifacts** published under the same **Version**, written after an underscore: `1.0.0_2`.
_Avoid_: Build number, rebuild

**Publish**:
To add a locally built **Artifact**, together with its **Manifest** entry, to a **Registry**. Pandabrew never builds a **Package** itself.
_Avoid_: Commit, push, upload, release

**Install**:
To place the contents of a **Package**'s **Artifact** on this Mac.
_Avoid_: Pour, set up, deploy

**Receipt**:
The record on a Mac that Pandabrew put one **Artifact** of a **Package** there. An **App** or **Bin** that no **Receipt** names is unmanaged: Pandabrew asks before it replaces one.
_Avoid_: Lockfile, install record, state

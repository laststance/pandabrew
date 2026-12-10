#!/bin/sh
# Installs Pandabrew: downloads the standalone `panda` binary for this Mac from
# the latest GitHub Release, checks its checksum and puts it into ~/.local/bin.
#
#   curl -fsSL https://pandabrew.laststance.io/install.sh | bash
#
# Environment:
#   PANDABREW_VERSION       install this version (for example 0.1.1) instead of the latest
#   PANDABREW_INSTALL_DIR   install into this folder instead of ~/.local/bin
#
# Nothing runs until the whole script has been downloaded: everything happens in main.
set -eu

REPO="laststance/pandabrew"

say() { printf '%s\n' "$*"; }
fail() {
  printf 'install.sh: %s\n' "$*" >&2
  exit 1
}

main() {
  [ "$(uname -s)" = "Darwin" ] || fail "Pandabrew runs on macOS only."
  # Ask the hardware first: in a shell under Rosetta, uname says x86_64 on Apple silicon.
  if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = "1" ]; then
    target="darwin-arm64"
  else
    case "$(uname -m)" in
      arm64) target="darwin-arm64" ;;
      x86_64) target="darwin-x64" ;;
      *) fail "unsupported architecture: $(uname -m)" ;;
    esac
  fi

  install_dir="${PANDABREW_INSTALL_DIR:-$HOME/.local/bin}"
  version="${PANDABREW_VERSION:-}"
  if [ -n "$version" ]; then
    base="https://github.com/$REPO/releases/download/v${version#v}"
  else
    base="https://github.com/$REPO/releases/latest/download"
  fi
  asset="panda-$target.gz"

  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT

  say "Downloading $asset"
  curl -fsSL "$base/$asset" -o "$tmp/$asset" || fail "could not download $base/$asset"
  curl -fsSL "$base/SHA256SUMS" -o "$tmp/SHA256SUMS" || fail "could not download $base/SHA256SUMS"

  # A line of SHA256SUMS is "<sha256>  <file name>".
  expected="$(awk -v name="$asset" '$2 == name { print $1 }' "$tmp/SHA256SUMS")"
  [ -n "$expected" ] || fail "SHA256SUMS has no entry for $asset"
  actual="$(shasum -a 256 "$tmp/$asset" | awk '{ print $1 }')"
  [ "$expected" = "$actual" ] || fail "checksum mismatch for $asset (expected $expected, got $actual)"

  gunzip -c "$tmp/$asset" >"$tmp/panda"
  chmod +x "$tmp/panda"
  installed="$("$tmp/panda" --version)" || fail "the downloaded binary does not run on this Mac"

  mkdir -p "$install_dir"
  # A rename within the folder: a running panda never sees half a file.
  mv "$tmp/panda" "$install_dir/.panda.new"
  mv -f "$install_dir/.panda.new" "$install_dir/panda"
  ln -sf panda "$install_dir/pandabrew"

  say "Installed panda $installed to $install_dir/panda"
  case ":$PATH:" in
    *":$install_dir:"*) ;;
    *) say "Add $install_dir to your PATH to run it." ;;
  esac
  say ""
  say "Next:"
  say "  panda registry init <owner/repo>   create your private Registry"
  say "  panda registry set <owner/repo>    or use one that exists"
}

main "$@"

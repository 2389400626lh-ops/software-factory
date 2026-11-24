#!/usr/bin/env bash
# Installs the pinned actionlint release into $ACTIONLINT_INSTALL_DIR (default ~/.local/bin).
# The archive is checked against a SHA-256 pinned in this file. No root needed.
set -euo pipefail

VERSION="1.7.12"
INSTALL_DIR="${ACTIONLINT_INSTALL_DIR:-$HOME/.local/bin}"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    asset="actionlint_${VERSION}_linux_amd64.tar.gz"
    sha256="8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8"
    ;;
  Darwin-arm64)
    asset="actionlint_${VERSION}_darwin_arm64.tar.gz"
    sha256="aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f"
    ;;
  *)
    echo "install-actionlint: no pinned build for $(uname -s)-$(uname -m); install actionlint by hand" >&2
    exit 1
    ;;
esac

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

url="https://github.com/rhysd/actionlint/releases/download/v${VERSION}/${asset}"
curl --fail --silent --show-error --location -o "$tmp/$asset" "$url"

if command -v sha256sum > /dev/null 2>&1; then
  actual="$(sha256sum "$tmp/$asset" | cut -d' ' -f1)"
else
  actual="$(shasum -a 256 "$tmp/$asset" | cut -d' ' -f1)"
fi
if [ "$actual" != "$sha256" ]; then
  echo "install-actionlint: checksum mismatch for $asset (expected $sha256, got $actual)" >&2
  exit 1
fi

tar -xzf "$tmp/$asset" -C "$tmp" actionlint
mkdir -p "$INSTALL_DIR"
install -m 0755 "$tmp/actionlint" "$INSTALL_DIR/actionlint"
echo "install-actionlint: installed actionlint ${VERSION} to $INSTALL_DIR/actionlint"

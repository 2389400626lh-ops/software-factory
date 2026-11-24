#!/usr/bin/env bash
# Installs the pinned gitleaks release into $GITLEAKS_INSTALL_DIR (default ~/.local/bin).
# The archive is checked against a SHA-256 pinned in this file, so a changed
# release asset fails the install. No root needed.
set -euo pipefail

VERSION="8.30.1"
INSTALL_DIR="${GITLEAKS_INSTALL_DIR:-$HOME/.local/bin}"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    asset="gitleaks_${VERSION}_linux_x64.tar.gz"
    sha256="551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb"
    ;;
  Darwin-arm64)
    asset="gitleaks_${VERSION}_darwin_arm64.tar.gz"
    sha256="b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5"
    ;;
  *)
    echo "install-gitleaks: no pinned build for $(uname -s)-$(uname -m); install gitleaks by hand" >&2
    exit 1
    ;;
esac

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

url="https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/${asset}"
curl --fail --silent --show-error --location -o "$tmp/$asset" "$url"

if command -v sha256sum > /dev/null 2>&1; then
  actual="$(sha256sum "$tmp/$asset" | cut -d' ' -f1)"
else
  actual="$(shasum -a 256 "$tmp/$asset" | cut -d' ' -f1)"
fi
if [ "$actual" != "$sha256" ]; then
  echo "install-gitleaks: checksum mismatch for $asset (expected $sha256, got $actual)" >&2
  exit 1
fi

tar -xzf "$tmp/$asset" -C "$tmp" gitleaks
mkdir -p "$INSTALL_DIR"
install -m 0755 "$tmp/gitleaks" "$INSTALL_DIR/gitleaks"
echo "install-gitleaks: installed gitleaks ${VERSION} to $INSTALL_DIR/gitleaks"
case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *) echo "install-gitleaks: add $INSTALL_DIR to PATH" ;;
esac

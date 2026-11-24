#!/usr/bin/env bash
# Hook (P0-11): compile the `factory` binary with Bun and smoke-test it.
#
# The entry point defaults to packages/cli/src/index.ts. Override it with
# FACTORY_ENTRY if P0-11 puts it somewhere else. Add real commands under
# "Smoke checks" once they exist, for example `factory validate examples/`.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

if [ ! -f packages/cli/package.json ]; then
  echo "factory-binary: skipped, packages/cli does not exist yet"
  exit 0
fi

entry="${FACTORY_ENTRY:-packages/cli/src/index.ts}"
out_dir="$(mktemp -d)"
trap 'rm -rf "$out_dir"' EXIT
bin="$out_dir/factory"

echo "factory-binary: compiling $entry"
bun build --compile "$entry" --outfile "$bin"

# On macOS, Bun's compiled output can carry a signature the kernel rejects
# (the binary is SIGKILLed on launch). An ad-hoc re-sign fixes it. Linux CI skips this.
if [ "$(uname -s)" = "Darwin" ]; then
  codesign --force --sign - "$bin" > /dev/null 2>&1
fi

echo "factory-binary: smoke checks"
"$bin" --help > /dev/null

# Smoke checks: add one line per command that must exit 0 (or fail on purpose).
# Example, once P0-11 lands:
#   "$bin" validate examples/
echo "factory-binary: ok"

#!/usr/bin/env bash
# Hook (P0-11): compile the `factory` binary with Bun and smoke-test it.
#
# Delegates to the package's own smoke script, which knows the entry point
# and the golden fixtures.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

if [ ! -f packages/cli/package.json ]; then
  echo "factory-binary: skipped, packages/cli does not exist yet"
  exit 0
fi

# packages/cli owns its smoke test: it compiles dist/factory (re-signing on macOS),
# runs it on the golden fixtures and checks --version, upward search and bad options.
echo "factory-binary: bun run --cwd packages/cli smoke"
bun run --cwd packages/cli smoke
echo "factory-binary: ok"

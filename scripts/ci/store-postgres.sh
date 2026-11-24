#!/usr/bin/env bash
# Hook (P0-02): store tests against Postgres.
#
# The store is exercised through the engine tests in packages/core, under
# Vitest (Node 24) and under `bun test`. It needs
# SF_TEST_POSTGRES_URL. CI points it at a Postgres service container; locally
# the hook is skipped unless you set the variable yourself.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

if [ ! -f packages/store/package.json ]; then
  echo "store-postgres: skipped, packages/store does not exist yet"
  exit 0
fi

if [ -z "${SF_TEST_POSTGRES_URL:-}" ]; then
  if [ "${CI:-}" = "true" ]; then
    echo "store-postgres: SF_TEST_POSTGRES_URL is not set (the CI service container should provide it)" >&2
    exit 1
  fi
  echo "store-postgres: skipped locally, set SF_TEST_POSTGRES_URL to run it against your own Postgres"
  exit 0
fi

echo "store-postgres: Vitest on Node"
bun run test -- packages/core
echo "store-postgres: bun test"
bun test packages/core

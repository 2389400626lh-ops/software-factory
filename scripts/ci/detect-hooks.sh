#!/usr/bin/env bash
# Prints which CI hooks apply to this checkout, one key=value line each.
# This is the only place that decides when a hook switches on. CI reads it into
# $GITHUB_OUTPUT, and `bun run ci` reads it from stdout.
#
# A hook is on when its code exists. Add a hook by adding a line here, a script
# next to this one, and a job in .github/workflows/ci.yml (see docs/ci.md).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
present() { if [ -e "$root/$1" ]; then echo true; else echo false; fi; }

# P0-02: the event store (SQLite and Postgres).
echo "store_postgres=$(present packages/store/package.json)"
# P0-11: the compiled `factory` binary.
echo "factory_binary=$(present packages/cli/package.json)"
# P0-07: the Go factory-net module.
echo "factory_net=$(present go/factory-net/go.mod)"
# P1-F4: the Go module behind packages/cel's Wasm.
echo "cel_wasm=$(present go/cel-wasm/go.mod)"
# P0-06, P0-17: the Docker and SSH sandbox conformance suite.
echo "sandbox_suite=$(present packages/sandbox/fixtures/check.sh)"
# P0-08: the gateway stack and its mutation check.
echo "gateway_stack=$(present spikes/gateway/run.sh)"

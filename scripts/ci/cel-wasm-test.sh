#!/usr/bin/env bash
# Hook (P1-F4): format-check, vet and test the Go module behind packages/cel's Wasm
# (go/cel-wasm), including the cost estimator for dyn operands (go/cel-wasm/budget).
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

if [ ! -f go/cel-wasm/go.mod ]; then
  echo "cel-wasm: skipped, go/cel-wasm does not exist"
  exit 0
fi

cd go/cel-wasm

unformatted="$(gofmt -l .)"
if [ -n "$unformatted" ]; then
  echo "cel-wasm: gofmt would change these files:" >&2
  echo "$unformatted" >&2
  exit 1
fi

go vet ./...
go test ./...
echo "cel-wasm: ok"

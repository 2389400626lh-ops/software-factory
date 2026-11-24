#!/usr/bin/env bash
# Hook (P0-07): vet, format-check and test the Go factory-net module.
# The unit tests must not need Docker or a Headscale server. Those belong in
# integration tests with their own switch.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

if [ ! -f go/factory-net/go.mod ]; then
  echo "factory-net: skipped, go/factory-net does not exist yet"
  exit 0
fi

cd go/factory-net

unformatted="$(gofmt -l .)"
if [ -n "$unformatted" ]; then
  echo "factory-net: gofmt would change these files:" >&2
  echo "$unformatted" >&2
  exit 1
fi

go vet ./...
go test ./...
echo "factory-net: ok"

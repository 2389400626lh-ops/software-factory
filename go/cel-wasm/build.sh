#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
output=../../packages/cel/src/cel.wasm.gz
tmp="$(mktemp -d)"
trap 'rm -r "$tmp"' EXIT
GOOS=wasip1 GOARCH=wasm CGO_ENABLED=0 go build -trimpath -buildmode=c-shared \
  -ldflags='-s -w -buildid=' -o "$tmp/cel.wasm" .
gzip -n -9 -c "$tmp/cel.wasm" > "$output"

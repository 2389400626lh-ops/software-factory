#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
if [[ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]]; then
  # nvm expects unset variables to be readable in some environments.
  set +u
  source "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
  nvm use
  set -u
fi
node -e 'if (process.versions.node.split(".")[0] !== "24") throw Error("Use Node 24")'

out="${1:-$root/spikes/cel/dist}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -r "$tmp"' EXIT

cp spikes/cel/candidates.package.json "$tmp/package.json"
cp spikes/cel/candidates.package-lock.json "$tmp/package-lock.json"
cp spikes/cel/{adapters,protobuf,run-candidate}.mjs "$tmp/"
(cd "$tmp" && npm ci --ignore-scripts --no-audit --no-fund)

mkdir -p "$tmp/packages" "$tmp/spikes/cel" "$tmp/bin" "$tmp/bundle"
cp -R packages/cel "$tmp/packages/cel"
cp spikes/cel/{run-go.ts,run-candidate.mjs,adapters.mjs} "$tmp/spikes/cel/"
(
  cd spikes/cel/suite
  go mod download cel.dev/expr
  spec="$(go list -m -f '{{.Dir}}' cel.dev/expr)"
  go run . "$spec/tests/simple/testdata" "$tmp/descriptors.bin" > "$tmp/corpus.jsonl"
  GOOS=wasip1 GOARCH=wasm CGO_ENABLED=0 go build -trimpath -buildmode=c-shared \
    -ldflags='-s -w -buildid=' -o "$tmp/conformance.wasm" .
)
gzip -dc packages/cel/src/cel.wasm.gz > "$tmp/factory.wasm"
node spikes/cel/run.mjs "$root" "$tmp" "$out"

#!/usr/bin/env bash
# Cross-compiles factory-net for the release targets and reports sizes.
#
#   spikes/net/build-matrix.sh    writes binaries to go/factory-net/bin/<os>-<arch>/
#
# Pure Go (CGO_ENABLED=0), so one machine builds every target.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT/go/factory-net"
LDFLAGS="-s -w -X main.version=${VERSION:-dev}"
TARGETS=(darwin/arm64 linux/amd64 linux/arm64)

go version
printf '\n| target | stripped (-s -w) | gzip -9 | unstripped | build s |\n|---|---|---|---|---|\n'
for t in "${TARGETS[@]}"; do
  os=${t%/*} arch=${t#*/}
  out="bin/$os-$arch/factory-net"
  start=$SECONDS
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -ldflags "$LDFLAGS" -o "$out" ./cmd/factory-net
  secs=$((SECONDS - start))
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -o "$out.unstripped" ./cmd/factory-net
  size=$(wc -c <"$out" | tr -d ' ')
  gz=$(gzip -9 -c "$out" | wc -c | tr -d ' ')
  full=$(wc -c <"$out.unstripped" | tr -d ' ')
  rm -f "$out.unstripped"
  mib() { awk -v b="$1" 'BEGIN { printf "%.1f MiB", b / 1048576 }'; }
  printf '| %s | %s | %s | %s | %s |\n' "$t" "$(mib "$size")" "$(mib "$gz")" "$(mib "$full")" "$secs"
done
echo
for t in "${TARGETS[@]}"; do
  file "bin/${t%/*}-${t#*/}/factory-net" | sed "s|$ROOT/go/factory-net/||"
done

#!/usr/bin/env bash
# P0-09 runtime spike: build compiled binaries, run them, measure. Usage: scripts/spike.sh [path-to-bun]
# Needs: bun, Docker (for the Linux binaries). Containers are named sf-p0-09-*, ports 59100-59199 on 127.0.0.1.
set -euo pipefail
BUN="${1:-bun}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${OUT:-$HERE/.out}"
mkdir -p "$OUT"
cd "$HERE"
echo "bun: $("$BUN" --version)"

for t in darwin-arm64 linux-x64 linux-arm64; do
  "$BUN" build --compile --target="bun-$t" src/main.bun.ts --outfile "$OUT/spike-$t" >/dev/null
  printf '%s size: %s bytes\n' "$t" "$(stat -f %z "$OUT/spike-$t" 2>/dev/null || stat -c %s "$OUT/spike-$t")"
done

# Bun 1.2.15 darwin binaries get an invalid ad-hoc signature and are SIGKILLed on launch; re-signing fixes it.
if ! "$OUT/spike-darwin-arm64" --selftest >/dev/null 2>&1; then
  echo "darwin binary failed to launch; re-signing (known Bun 1.2.x issue)"
  codesign --remove-signature "$OUT/spike-darwin-arm64"
  codesign -s - "$OUT/spike-darwin-arm64"
fi

field() { python3 -c "import sys,json;d=json.load(sys.stdin);print(d['pass'],d['rssMb'],d['msSinceStart'],d['results']['docker'].get('ok'))"; }

echo "--- darwin-arm64 (native), 10 runs: wall ms per run, then selftest summary"
for i in $(seq 10); do
  s=$(python3 -c 'import time;print(time.time())')
  "$OUT/spike-darwin-arm64" --selftest >"$OUT/darwin.json"
  python3 -c "import time;print(round((time.time()-$s)*1000))"
done | sort -n | tr '\n' ' '; echo
field <"$OUT/darwin.json"
/usr/bin/time -l "$OUT/spike-darwin-arm64" --selftest 2>&1 >/dev/null | grep -E "maximum resident|real"

for t in linux-arm64 linux-x64; do
  plat="linux/${t#linux-}"; plat="${plat/x64/amd64}"
  echo "--- $t in Docker ($plat), 10 runs"
  docker run --rm --name "sf-p0-09-$t" --platform "$plat" -v "$OUT:/o:ro" debian:bookworm-slim bash -c '
    for i in $(seq 10); do s=$(date +%s%N); /o/spike-'"$t"' --selftest > /tmp/r.json; e=$(date +%s%N); echo $(( (e-s)/1000000 )); done | sort -n | tr "\n" " "; echo
    cat /tmp/r.json | grep -E "\"(pass|rssMb|msSinceStart)\"|yamlAjvBad" | head -5
    grep VmHWM /proc/self/status >/dev/null; /o/spike-'"$t"' --selftest >/dev/null; echo ok'
done

echo "--- serve mode in Docker, curl from host on 127.0.0.1:59110"
docker run -d --rm --name sf-p0-09-serve --platform linux/arm64 -p 127.0.0.1:59110:59110 -v "$OUT:/o:ro" debian:bookworm-slim /o/spike-linux-arm64 --serve 59110 0.0.0.0 >/dev/null
for i in $(seq 30); do curl -sf http://127.0.0.1:59110/health && break || sleep 0.2; done; echo
curl -s -X POST --data $'name: x\nsteps: [a]' http://127.0.0.1:59110/validate; echo
docker rm -f sf-p0-09-serve >/dev/null

echo "--- Node 24 (type stripping, no build)"
node --version
node src/main.ts --selftest | grep -E '"(pass|rssMb|msSinceStart|runtime)"'

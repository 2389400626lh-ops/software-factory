#!/usr/bin/env bash
# Shared host and Debian smoke checks. The input directory holds the extracted
# release and a copy of examples, and this shell runs with a fresh environment.
set -euo pipefail

root=$(pwd -P)
prefix="$root/$1"
version=$2
export HOME="$root/home"
export PATH="$root/path:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
mkdir -p "$HOME" "$root/path" "$root/project"
ln -s "$prefix/bin/factory" "$root/path/factory"
cd "$root/project"

test "$(factory --version)" = "$version"
echo "smoke: version $version via symlink on PATH"

factory validate "$root/examples" --json | jq -e '.ok and .problems == []'
git init -q
printf '%s\n' '{"name":"release-smoke","scripts":{"test":"echo ok"}}' > package.json
factory init --json | jq -e '.ok and any(.files[]; .path == ".factory/workflows/dev.issue-to-pr.yaml" and .action == "created")'
test -f .factory/workflows/dev.issue-to-pr.yaml
factory validate --json | jq -e '.ok and .problems == []'
factory simulate --title "Fix the typo" --json | jq -e '.ok and .status == "succeeded" and .replayMatches'
echo "smoke: validated examples and initialized, validated and simulated a project"

# FACTORY_NET_BIN is observable without starting any proxy. A malformed bunfig
# would fail during Bun startup if the compiled runtime tried to parse it.
printf '%s\n' 'FACTORY_NET_BIN=/bin/sh' > .env
printf '%s\n' '[unclosed' > bunfig.toml
factory up --print-paths |
  jq -e --arg prefix "$prefix" '
    .webDir == ($prefix + "/share/factory/web") and
    .factoryNet == ($prefix + "/bin/factory-net") and
    .gateway.context == ($prefix + "/share/factory/gateway") and
    .gateway.command == ("docker build -t agentrail-egress-gateway:local " + $prefix + "/share/factory/gateway")'
test -f "$prefix/share/factory/gateway/Dockerfile"
case "$("$prefix/bin/factory-net" --version)" in
  "factory-net $version ("*) ;;
  *) echo "smoke: unexpected factory-net version" >&2; exit 1 ;;
esac
echo "smoke: resolved the installed web app, factory-net and gateway context"

factory up --port 0 --ready-json > "$root/up.out" 2> "$root/up.err" &
pid=$!
cleanup() {
  kill -KILL "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  cat "$root/up.out" "$root/up.err" >&2
}
trap cleanup EXIT
trap 'exit 1' INT TERM
for _ in $(seq 1 30); do
  if [ -s "$root/up.out" ]; then break; fi
  kill -0 "$pid"
  sleep 1
done
url=$(head -n 1 "$root/up.out" | jq -er --arg version "$version" '
  select(.event == "ready" and .version == $version and .port > 0) |
  .url | select(test("^http://127\\.0\\.0\\.1:[0-9]+$"))')
curl --fail --silent --show-error --max-time 10 "$url/api/v0/health" |
  jq -e --arg version "$version" '.ok and .version == $version and .capabilities == []'
curl --fail --silent --show-error --max-time 10 "$url/" -o "$root/index.html"
cmp "$root/index.html" "$prefix/share/factory/web/index.html"
kill -TERM "$pid"
for _ in $(seq 1 15); do
  if ! kill -0 "$pid" 2>/dev/null; then break; fi
  sleep 1
done
if kill -0 "$pid" 2>/dev/null; then
  echo "smoke: server did not stop after SIGTERM" >&2
  exit 1
fi
wait "$pid"
trap - EXIT
grep -q '^factory up: stopped$' "$root/up.out"
echo "smoke: served health and the installed index.html, then stopped cleanly"

# A partial install still resolves against its own prefix, even inside a checkout.
mkdir -p go/factory-net/bin apps/web/dist nested
touch go/factory-net/Dockerfile.gateway apps/web/dist/index.html
ln -s /bin/sh go/factory-net/bin/factory-net
mv "$prefix/bin/factory-net" "$root/factory-net.saved"
mv "$prefix/share/factory/web" "$root/web.saved"
cd nested
PATH="$root/project/go/factory-net/bin:$PATH" factory up --print-paths |
  jq -e --arg prefix "$prefix" '.factoryNet == null and .webDir == ($prefix + "/share/factory/web")'
factory up --demo --port 0 > "$root/missing.out" 2>&1 &
pid=$!
trap cleanup EXIT
for _ in $(seq 1 10); do
  if ! kill -0 "$pid" 2>/dev/null; then break; fi
  sleep 1
done
if kill -0 "$pid" 2>/dev/null || wait "$pid"; then exit 1; fi
trap - EXIT
grep -F "Missing installed web app at $prefix/share/factory/web" "$root/missing.out"
echo "smoke: ignored local configuration and rejected the partial installation"

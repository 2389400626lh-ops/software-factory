#!/usr/bin/env bash
# Reproduces the P0-08 spike: agentgateway + credential broker + negative tests.
#
#   ./run.sh               full run, then tear everything down
#   ./run.sh --keep        leave the stack running afterwards (for poking at it)
#   ./run.sh --mutations   also prove each control is load-bearing (about 2 min more)
#   ./run.sh --down        tear down a stack left behind by --keep
#
# Needs Docker, Bun >= 1.2.15 and Node 24 (picked up through nvm if present).
# Uses ports 59000-59041 on 127.0.0.1 and containers named sf-p0-08-*.
# No real credential is involved: every key is generated here and deleted at the end.
set -euo pipefail

SPIKE_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SPIKE_DIR/../.." && pwd)"
cd "$SPIKE_DIR"

KEEP=0
MUTATIONS=0
DOWN_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --keep) KEEP=1 ;;
    --mutations) MUTATIONS=1 ;;
    --down) DOWN_ONLY=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

export SF_UID="$(id -u)" SF_GID="$(id -g)"

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

teardown() {
  docker compose down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$SPIKE_DIR/.run"
}

if [ "$DOWN_ONLY" = 1 ]; then
  teardown
  echo "stack removed"
  exit 0
fi

# Node 24 is not always the default (AGENTS.md).
if ! node -v 2>/dev/null | grep -q '^v24\.'; then
  if [ -s "$HOME/.nvm/nvm.sh" ]; then
    set +u
    # shellcheck disable=SC1091
    . "$HOME/.nvm/nvm.sh"
    cd "$REPO_DIR"
    nvm use >/dev/null || true
    cd "$SPIKE_DIR"
    set -u
  fi
fi
node -v | grep -q '^v24\.' || { echo "Node 24 is required (found $(node -v 2>/dev/null || echo none))" >&2; exit 1; }
command -v bun >/dev/null || { echo "bun is required" >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "Docker is not running" >&2; exit 1; }
[ -d "$REPO_DIR/node_modules/jose" ] || (cd "$REPO_DIR" && bun install)

RESULT=1
finish() {
  if [ "$KEEP" = 1 ] && [ "$RESULT" = 0 ]; then
    echo
    echo "Stack left running (--keep). Try: bun scripts/mint-run-token.ts --profile bugfix-small"
    echo "Remove it with: ./run.sh --down"
  else
    if [ "$RESULT" != 0 ]; then
      echo
      echo "FAILED. Container logs (last 30 lines each):"
      docker compose logs --tail 30 2>/dev/null || true
    fi
    teardown
  fi
}
trap finish EXIT

step "1/8 typecheck the spike"
(cd "$REPO_DIR" && bun x tsc -p spikes/gateway/tsconfig.json)

step "2/8 broker unit tests (no Docker), on Node (Vitest) and on Bun"
(cd "$REPO_DIR" && bun x vitest run packages/broker)
(cd "$REPO_DIR" && bun test packages/broker)

step "3/8 generate runtime keys and start the stack"
teardown
bun src/setup.ts
docker compose up -d --quiet-pull
printf 'waiting for the gateway '
for _ in $(seq 1 120); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:59000/mcp || true)"
  [ "$code" = 401 ] && break
  printf '.'
  sleep 0.5
done
echo " HTTP $code"
[ "$code" = 401 ] || { echo "gateway did not come up" >&2; exit 1; }
docker compose ps --format 'table {{.Name}}\t{{.Status}}\t{{.Ports}}'
if docker compose ps --format '{{.Ports}}' | grep -E '0\.0\.0\.0|\[::\]' >/dev/null; then
  echo "a port is published on a non-loopback address" >&2
  exit 1
fi

step "4/8 end-to-end tests on Node 24 (Vitest)"
bun x vitest run --config vitest.config.ts

step "5/8 end-to-end tests on Bun"
bun test ./test

step "6/8 what the mock upstream logged for the bearer tokens it received (sample)"
docker logs sf-p0-08-upstream-tracker 2>&1 | grep '"event":"bearer_token"' | tail -4
echo "..."
echo "tracker: $(docker logs sf-p0-08-upstream-tracker 2>&1 | grep -c '"event":"bearer_token"') token sightings," \
  "$(docker logs sf-p0-08-upstream-tracker 2>&1 | grep '"event":"bearer_token"' | grep -c '"accepted":false') rejected"
echo "wiki:    $(docker logs sf-p0-08-upstream-wiki 2>&1 | grep -c '"event":"bearer_token"') token sightings," \
  "$(docker logs sf-p0-08-upstream-wiki 2>&1 | grep '"event":"bearer_token"' | grep -c '"accepted":false') rejected"

step "7/8 no token material in any container log"
LOGS="$(docker compose logs --no-color 2>&1)"
echo "scanned $(printf '%s\n' "$LOGS" | wc -l | tr -d ' ') log lines from $(docker compose ps -q | wc -l | tr -d ' ') containers"
if printf '%s\n' "$LOGS" | grep -E 'eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.|sim_rt_[0-9a-f]{8,}|BEGIN [A-Z ]*PRIVATE KEY|"d":"' >/dev/null; then
  echo "token or key material found in container logs" >&2
  exit 1
fi
echo "none found (JWTs, refresh tokens, private keys)"

step "8/8 latency of the security path"
bun scripts/measure.ts

if [ "$MUTATIONS" = 1 ]; then
  step "extra: mutation check (break each control, expect the tests to notice)"
  bun scripts/mutation-check.ts
fi

RESULT=0
step "PASSED"

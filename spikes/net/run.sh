#!/usr/bin/env bash
# P0-07 demo: factory-net nodes on a self-hosted Headscale tailnet.
#
#   spikes/net/run.sh            build, run the demo, tear everything down
#   KEEP=1 spikes/net/run.sh     leave Headscale and the nodes running
#
# Starts Headscale in Docker (127.0.0.1:58080), then three factory-net nodes
# as separate processes with separate state dirs: worker-1 and worker-2
# (tag:worker) and alice-laptop (a user node). Each node exposes a local
# TypeScript server on tailnet port 80. demo.ts checks who can call whom and
# what WhoIs returns, and writes spikes/net/results/latest.json.
#
# Needs: docker, go (1.24+; fetches the 1.27.4 toolchain tsnet requires),
# bun. Pre-auth keys are created at runtime, kept in a 0700 temp dir, expired
# once the nodes have joined, and deleted at exit. Nothing is committed.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
BIN="$ROOT/go/factory-net/bin/factory-net"
COMPOSE=(docker compose -f "$HERE/docker-compose.yml")
CONTROL_URL=http://127.0.0.1:58080
OUT="$HERE/results/latest.json"
# Unix socket paths are limited to ~104 bytes on macOS: keep the run dir short.
RUN=$(mktemp -d /tmp/sf-p0-07.XXXXXX)
chmod 700 "$RUN"
mkdir -p "$RUN/keys" "$RUN/logs" "$HERE/results"
PIDS=()

say() { printf '\n==> %s\n' "$*"; }

cleanup() {
  local code=$?
  if [[ "${KEEP:-}" == 1 ]]; then
    say "KEEP=1: leaving processes (${PIDS[*]:-}) and Headscale running; run dir $RUN"
    return
  fi
  say "cleanup"
  for pid in "${PIDS[@]:-}"; do
    [[ -n "$pid" ]] && kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  if [[ $code -ne 0 ]]; then
    say "failed (exit $code); last log lines:"
    for f in "$RUN"/logs/*.log; do
      [[ -f "$f" ]] && { echo "--- $(basename "$f")"; tail -n 15 "$f"; }
    done
  fi
  rm -rf "$RUN"
  exit $code
}
trap cleanup EXIT

json_field() { # json_field <field>  (reads JSON on stdin)
  bun -e 'const v = JSON.parse(await new Response(Bun.stdin.stream()).text()); const f = process.argv[1]; const x = f.split(".").reduce((o, k) => o?.[k], v); if (x === undefined) process.exit(1); console.log(typeof x === "object" ? JSON.stringify(x) : x);' "$1"
}

hs() { docker exec sf-p0-07-headscale headscale "$@"; }

wait_running() { # wait_running <node> <timeout seconds>
  local sock="$RUN/$1/factory-net.sock" deadline=$((SECONDS + $2)) state=""
  while ((SECONDS < deadline)); do
    if [[ -S "$sock" ]]; then
      state=$(curl -s --unix-socket "$sock" http://factory-net/status | json_field backendState || true)
      [[ "$state" == Running ]] && return 0
    fi
    sleep 0.2
  done
  echo "$1 not Running after $2 s (last state: ${state:-none})" >&2
  return 1
}

start_node() { # start_node <hostname> <udp port> <local server port> [authkey file]
  local name=$1 udp=$2 local_port=$3 key=${4:-}
  local args=(node --control-url "$CONTROL_URL" --state-dir "$RUN/$name" --hostname "$name"
    --port "$udp" --expose "80=http://127.0.0.1:$local_port")
  [[ -n "$key" ]] && args+=(--authkey-file "$key")
  # Headscale's embedded DERP is plain HTTP here; see headscale/config.yaml.
  TS_DEBUG_USE_DERP_HTTP=1 "$BIN" "${args[@]}" >>"$RUN/logs/$name.log" 2>&1 &
  PIDS+=($!)
  eval "PID_${name//-/_}=$!"
}

start_server() { # start_server <name> <port>
  bun "$HERE/worker-server.ts" --name "$1" --port "$2" --socket "$RUN/$1/factory-net.sock" \
    >>"$RUN/logs/$1-server.log" 2>&1 &
  PIDS+=($!)
}

for tool in docker go bun curl; do
  command -v "$tool" >/dev/null || { echo "run.sh: $tool is required" >&2; exit 1; }
done

say "build factory-net"
(cd "$ROOT/go/factory-net" && go build -trimpath -ldflags "-s -w -X main.version=spike" -o "$BIN" ./cmd/factory-net)
"$BIN" version

say "start Headscale (sf-p0-07-headscale on 127.0.0.1:58080)"
"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
"${COMPOSE[@]}" up -d --wait
hs version | head -1

say "create users and pre-auth keys (keys never printed)"
hs users create factory-admin >/dev/null
hs users create alice --display-name "Alice" >/dev/null
ALICE_ID=$(hs users list -o json | bun -e 'const u = JSON.parse(await new Response(Bun.stdin.stream()).text()); console.log(u.find((x) => x.name === "alice").id)')
(
  umask 077
  hs preauthkeys create --tags tag:worker --reusable --expiration 10m -o json >"$RUN/keys/worker.json"
  hs preauthkeys create --user "$ALICE_ID" --expiration 10m -o json >"$RUN/keys/alice.json"
  json_field key <"$RUN/keys/worker.json" >"$RUN/keys/worker.key"
  json_field key <"$RUN/keys/alice.json" >"$RUN/keys/alice.key"
)
echo "worker key: tags $(json_field acl_tags <"$RUN/keys/worker.json"), reusable; alice key: user $ALICE_ID"

say "start the TypeScript servers behind each node"
start_server worker-1 58010
start_server worker-2 58011
start_server alice-laptop 58012

say "start three factory-net nodes"
T0=$SECONDS
start_node worker-1 58041 58010 "$RUN/keys/worker.key"
start_node worker-2 58042 58011 "$RUN/keys/worker.key"
start_node alice-laptop 58043 58012 "$RUN/keys/alice.key"
for n in worker-1 worker-2 alice-laptop; do wait_running "$n" 60; done
echo "all three Running after $((SECONDS - T0)) s"

say "expire the pre-auth keys now that every node has joined"
for f in worker alice; do
  hs preauthkeys expire --id "$(json_field id <"$RUN/keys/$f.json")" >/dev/null
done
rm -f "$RUN"/keys/*
hs nodes list -o json | bun -e '
  const nodes = JSON.parse(await new Response(Bun.stdin.stream()).text());
  for (const n of nodes)
    console.log(`${String(n.given_name ?? n.name).padEnd(14)} ${(n.ip_addresses ?? []).join(",").padEnd(30)} user=${n.user?.name ?? "-"} tags=${[...(n.tags ?? []), ...(n.forced_tags ?? [])].join(",") || "-"}`);' || true

say "check the policy's tests against the live tailnet"
hs policy check -f /etc/headscale/policy.hujson

say "demo"
bun "$HERE/demo.ts" --run "$RUN" --out "$OUT" --phase main

say "restart worker-1 from its state dir, with no auth key (the key is expired anyway)"
kill "$PID_worker_1"
wait "$PID_worker_1" 2>/dev/null || true
start_node worker-1 58041 58010
wait_running worker-1 60
bun "$HERE/demo.ts" --run "$RUN" --out "$OUT" --phase restart

say "outbound connections held by the factory-net processes"
if command -v lsof >/dev/null; then
  pids=$(pgrep -d, -f "$BIN node" || true)
  # Everything should be loopback, the tailnet (100.64/10) or a local interface.
  echo "established TCP:"
  lsof -nP -a -p "$pids" -iTCP -sTCP:ESTABLISHED 2>/dev/null | awk 'NR>1 {print $9}' | sort | uniq -c || true
  echo "UDP sockets (WireGuard/magicsock):"
  lsof -nP -a -p "$pids" -iUDP 2>/dev/null | awk 'NR>1 {print $9}' | sort | uniq -c || true
else
  echo "lsof not found; skipped"
fi

say "done: evidence in ${OUT#"$ROOT/"}"

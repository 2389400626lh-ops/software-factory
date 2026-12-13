#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../../.."
report_only=${1:-}
runtime=${SF_SANDBOX_RUNNER:-both}
case "$runtime" in
  node|bun|both) ;;
  *) echo "Expected SF_SANDBOX_RUNNER=node, bun or both" >&2; exit 1 ;;
esac
if [[ "$report_only" != --report-only ]]; then
  if ! command -v docker >/dev/null || ! docker info >/dev/null 2>&1; then
    echo "Skipping Docker and SSH conformance: Docker CLI or daemon unavailable."
    exit 0
  fi
  if [[ $(node -p 'process.versions.node.split(".")[0]') != 24 ]]; then
    echo "Load the repository's Node 24 with nvm use before running this script." >&2
    exit 1
  fi

  umask 077
  fixture_dir=$(mktemp -d)
  export SANDBOX_SSH_IDENTITY_FILE="$fixture_dir/id_ed25519"
  export SANDBOX_SSH_PUBLIC_KEY="$SANDBOX_SSH_IDENTITY_FILE.pub"
  export SANDBOX_SSH_KNOWN_HOSTS="$fixture_dir/known_hosts"
  compose=(docker compose -f packages/sandbox/fixtures/compose.yaml)

  cleanup() {
    local status=$?
    trap - EXIT
    "${compose[@]}" down -v || status=1
    rm -r "$fixture_dir"
    exit "$status"
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  ssh-keygen -q -t ed25519 -N '' -f "$SANDBOX_SSH_IDENTITY_FILE"
  # Only the public key is mounted and it must be readable by the fixture's sandbox user.
  chmod 644 "$SANDBOX_SSH_PUBLIC_KEY"
  "${compose[@]}" up --build -d

  binding=$("${compose[@]}" port sshd 22)
  export SANDBOX_SSH_PORT="${binding##*:}"

  ready=0
  for _ in {1..30}; do
    if public_key=$("${compose[@]}" exec -T sshd cat /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null); then
      printf '[127.0.0.1]:%s %s\n' "$SANDBOX_SSH_PORT" "$public_key" > "$SANDBOX_SSH_KNOWN_HOSTS"
      if ssh -F /dev/null -T -p "$SANDBOX_SSH_PORT" -l sandbox -i "$SANDBOX_SSH_IDENTITY_FILE" \
        -o BatchMode=yes -o StrictHostKeyChecking=yes \
        -o "UserKnownHostsFile=$SANDBOX_SSH_KNOWN_HOSTS" -o ConnectTimeout=2 \
        127.0.0.1 true 2>/dev/null; then
        ready=1
        break
      fi
    fi
    sleep 1
  done
  if [[ $ready != 1 ]]; then
    echo "SSH fixture did not become ready." >&2
    exit 1
  fi
fi

# Report each runner's actual argument list. In report-only mode the same
# dispatch is exercised without starting the fixtures or running the tests.
bun() {
  local runner
  if [[ "$report_only" != --report-only ]]; then
    command bun "$@"
  fi
  if [[ "$1" == run && "$2" == test && "$3" == --no-file-parallelism ]]; then
    runner=Vitest
    shift 3
  elif [[ "$1" == test ]]; then
    runner=Bun
    shift
  else
    echo "sandbox-suite: unexpected test command" >&2
    return 1
  fi
  printf 'sandbox-test-gates %s SANDBOX_REFERENCE_TESTS=%s MCP_UP_SUITE=%s\n' "$runner" "$SANDBOX_REFERENCE_TESTS" "$MCP_UP_SUITE"
  local file
  for file in "$@"; do
    printf 'sandbox-test-file %s %s\n' "$runner" "$file"
  done
}

export SANDBOX_REFERENCE_TESTS=1
export MCP_UP_SUITE=1
export SF_P2_41_SSH_PREVIEW=1
tests=()
while IFS= read -r file || [[ -n "$file" ]]; do
  [[ -z "$file" ]] || tests+=("./$file")
done < scripts/ci/sandbox-test-files.txt
if [[ ${#tests[@]} -eq 0 ]]; then
  echo "sandbox-suite: no test files listed" >&2
  exit 1
fi
echo "sandbox-suite: Docker and SSH test files"
printf '  %s\n' "${tests[@]}"
if [[ "$runtime" != bun ]]; then
  bun run test --no-file-parallelism "${tests[@]}"
fi
if [[ "$runtime" != node ]]; then
  bun test "${tests[@]}"
fi

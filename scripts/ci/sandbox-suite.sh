#!/usr/bin/env bash
# Hook (P0-06, P0-17): the Docker and SSH sandbox conformance suite.
#
# Delegates to packages/sandbox/fixtures/check.sh. That script starts an sshd container
# on an ephemeral 127.0.0.1 port, makes a throwaway Ed25519 key and pins the server host key, then runs
# the Docker and SSH test files on the selected runner (both locally).
#
# check.sh skips with exit 0 when Docker is missing. That is right on a laptop and wrong in
# CI, so this wrapper checks the tools first: in CI (CI=true) a missing tool fails the job,
# and locally it skips with a message.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

if [ ! -f packages/sandbox/fixtures/check.sh ]; then
  echo "sandbox-suite: skipped, packages/sandbox/fixtures/check.sh does not exist"
  exit 0
fi

missing=""
for tool in docker ssh ssh-keygen; do
  command -v "$tool" > /dev/null 2>&1 || missing="$missing $tool"
done
if [ -z "$missing" ]; then
  docker compose version > /dev/null 2>&1 || missing="$missing docker-compose-plugin"
  docker info > /dev/null 2>&1 || missing="$missing docker-daemon"
fi
if [ -n "$missing" ]; then
  if [ "${CI:-}" = "true" ]; then
    echo "sandbox-suite: CI cannot run the suite, missing:$missing" >&2
    exit 1
  fi
  echo "sandbox-suite: skipped locally, missing:$missing"
  exit 0
fi

echo "sandbox-suite: packages/sandbox/fixtures/check.sh"
bash packages/sandbox/fixtures/check.sh
if [ "$(uname -s)" = Linux ]; then
  uid=$(id -u)
  if [ "$uid" -eq 0 ] || [ "$uid" -eq 65534 ]; then
    echo "sandbox-suite: the Linux preview test needs a worker uid other than 0 or 65534" >&2
    exit 1
  fi
  # check.sh builds this pinned runner image during Docker conformance.
  export SF_P2_41_PREVIEW_IMAGE=sf-p2-10-runner:local
  if [[ "${SF_SANDBOX_RUNNER:-both}" != bun ]]; then
    bun run test packages/sandbox/test/preview.test.ts
  fi
  if [[ "${SF_SANDBOX_RUNNER:-both}" != node ]]; then
    bun test packages/sandbox/test/preview.test.ts
  fi
fi
echo "sandbox-suite: ok"

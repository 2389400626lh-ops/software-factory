#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
fixture_dir=$(mktemp -d)
name=sf-p2-41-sshd
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || :
  rm -r "$fixture_dir"
}
trap cleanup EXIT
export SANDBOX_SSH_IDENTITY_FILE="$fixture_dir/id_ed25519"
export SANDBOX_SSH_KNOWN_HOSTS="$fixture_dir/known_hosts"
ssh-keygen -q -t ed25519 -N '' -f "$SANDBOX_SSH_IDENTITY_FILE"
docker run --pull never --detach --rm --init --name "$name" --user root \
  -p 127.0.0.1::22 -v "$SANDBOX_SSH_IDENTITY_FILE.pub:/etc/ssh/fixture_authorized_keys:ro" \
  "${SF_P2_41_SSH_IMAGE:-sf-p0-17-reference:local}" sh -ec '
    ssh-keygen -q -t ed25519 -N "" -f /etc/ssh/ssh_host_ed25519_key
    exec /usr/sbin/sshd -D -e -h /etc/ssh/ssh_host_ed25519_key \
       -o AuthorizedKeysFile=/etc/ssh/fixture_authorized_keys -o PasswordAuthentication=no \
       -o KbdInteractiveAuthentication=no -o PermitRootLogin=no -o AllowTcpForwarding=yes \
       -o PermitOpen=127.0.0.1:38101 -o AllowStreamLocalForwarding=no -o GatewayPorts=no -o AllowUsers=sandbox' >/dev/null
binding=$(docker port "$name" 22)
export SANDBOX_SSH_PORT="${binding##*:}"
for _ in {1..25}; do
  if public_key=$(docker exec "$name" cat /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null); then
    printf '[127.0.0.1]:%s %s\n' "$SANDBOX_SSH_PORT" "$public_key" >"$SANDBOX_SSH_KNOWN_HOSTS"
    break
  fi
  sleep 1
done
SF_P2_41_SSH_PREVIEW=1 bun test packages/sandbox/test/ssh.test.ts

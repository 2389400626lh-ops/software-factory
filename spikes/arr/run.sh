#!/usr/bin/env bash
set -euo pipefail

spike_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
release=v1.17.1
commit=d13691cead1bc6e0ca12e95161ce7f4bdcdaea34
repo=https://github.com/AgenticResourceRegistry/AgenticResourceRegistry
assets=$repo/releases/download/$release
project=sf-p0-05

if (( $# > 1 )); then
  echo "Usage: $0 [new-output-directory]" >&2
  exit 2
fi

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)
    cli_asset=observal-macos-arm64
    cli_digest=c479e66a006df18e8731f3c8b475da59dd5c208dc140e6eba3a5112a2391f750 ;;
  Linux-aarch64|Linux-arm64)
    cli_asset=observal-linux-arm64
    cli_digest=7aa6685e4afdef477ae659342ef6bc156bb6c56287b7d717075fae39e43f3304 ;;
  Linux-x86_64)
    cli_asset=observal-linux-x64
    cli_digest=ace08ebdcbccbcbab4844e255ccbc91339457b447070a755d03456a61e58c4b5 ;;
  *)
    echo 'Requires macOS arm64, Linux arm64 or Linux x86_64.' >&2
    exit 2 ;;
esac

for tool in curl docker git python3 shasum tar; do
  command -v "$tool" >/dev/null
done
docker compose version
for resource in container network volume; do
  flags=(-q)
  if [[ "$resource" == container ]]; then flags+=(-a); fi
  existing=$(docker "$resource" ls "${flags[@]}" --filter "label=com.docker.compose.project=$project")
  if [[ -n "$existing" ]]; then
    echo "Compose project $project already has $resource resources. Use a clean project." >&2
    exit 2
  fi
done

if (( $# )); then
  mkdir "$1"
  output=$(cd "$1" && pwd)
else
  output=$(mktemp -d "${TMPDIR:-/tmp}/sf-p0-05-output.XXXXXX")
fi
scratch=$(mktemp -d "${TMPDIR:-/tmp}/sf-p0-05-run.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
echo "Evidence and renders in $output"
exec > >(tee "$output/evidence.txt") 2>&1

verify_asset() {
  curl --fail --silent --show-error --location --retry 2 "$assets/$1" -o "$2"
  printf '%s  %s\n' "$3" "$2" | shasum -a 256 --check --status
  printf 'SHA-256 verified %s %s\n' "$1" "$3"
}

tag_commit=$(git ls-remote "$repo.git" "refs/tags/$release^{}" | cut -f 1)
[[ "$tag_commit" == "$commit" ]]
printf 'ARR release %s at %s\n' "$release" "$commit"
verify_asset "observal-server-$release.tar.gz" "$scratch/server.tgz" \
  e8628c1c4ca00177100f5bf8be4b515c4dc1f6ee53dabfcd107ceeb7522416d6
verify_asset "$cli_asset" "$scratch/observal" "$cli_digest"
chmod +x "$scratch/observal"
tar -xzf "$scratch/server.tgz" -C "$scratch"
package=$scratch/observal-server-$release
mkdir -p "$package/secrets/postgres" "$package/secrets/clickhouse"
cp "$spike_dir/spike.env" "$package/.env"

# Compose interpolates the calling shell before its env file. Give it a clean
# environment so ambient variables cannot override the isolated fixture.
cat > "$scratch/compose" <<'WRAPPER'
#!/usr/bin/env bash
set -euo pipefail
exec env -i HOME="$HOME" PATH="$PATH" docker compose --progress quiet --env-file "$ARR_SPIKE_PACKAGE/.env" \
  --project-name sf-p0-05 -f "$ARR_SPIKE_PACKAGE/docker-compose.yml" \
  -f "$ARR_SPIKE_OVERRIDE" "$@"
WRAPPER
chmod +x "$scratch/compose"
compose() {
  ARR_SPIKE_PACKAGE="$package" ARR_SPIKE_OVERRIDE="$spike_dir/compose.override.yml" \
    "$scratch/compose" "$@"
}
cleanup() {
  local status=$?
  trap - EXIT
  if compose down --volumes; then
    echo 'Compose teardown removed project containers, network and volumes. Images retained.'
  else
    status=1
  fi
  rm -rf "$scratch"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
compose config --quiet
echo '$ docker compose pull'
compose pull --quiet
echo '$ docker compose up -d --pull never --wait --wait-timeout 120'
start=$SECONDS
compose up -d --pull never --wait --wait-timeout 120
health=$(curl --noproxy '*' -fsS --max-time 5 http://127.0.0.1:56800/health)
printf '%s\n' "$health" | python3 -I -c 'import json,sys; health=json.load(sys.stdin); print(json.dumps(health)); assert health["status"] == "ok" and health["initialized"]'
printf 'Stack ready in %ss (images already local, fresh volumes)\n' "$((SECONDS - start))"
echo '$ docker compose config --images | sort -u | xargs docker image inspect'
compose config --images | sort -u | while IFS= read -r image; do
  printf '%s ' "$image"
  docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Size}} bytes' "$image"
done

ARR_SPIKE_PACKAGE="$package" ARR_SPIKE_OVERRIDE="$spike_dir/compose.override.yml" \
  python3 -I -u "$spike_dir/check.py" "$scratch/compose" "$scratch/observal" "$output"

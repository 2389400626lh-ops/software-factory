#!/usr/bin/env bash
# DCO check (CONTRIBUTING.md, "Sign off your commits"): every non-merge commit in
# <base>..<head> must carry a `Signed-off-by:` trailer from its own author.
# CI runs it on pull requests. Locally, check your branch before you open one:
#
#   bash scripts/ci/dco-check.sh origin/main HEAD
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

base="${1:?usage: dco-check.sh <base> <head>}"
head="${2:?usage: dco-check.sh <base> <head>}"

checked=0
missing=0
while IFS= read -r sha; do
  checked=$((checked + 1))
  author="$(git log -1 --format='%ae' "$sha" | tr '[:upper:]' '[:lower:]')"
  signoffs="$(git log -1 --format='%(trailers:key=Signed-off-by,valueonly)' "$sha" | tr '[:upper:]' '[:lower:]')"
  if ! grep -qF "<${author}>" <<< "$signoffs"; then
    echo "dco: $(git log -1 --format='%h %s' "$sha")" >&2
    missing=$((missing + 1))
  fi
done < <(git rev-list --no-merges "${base}..${head}")

if [ "$missing" -gt 0 ]; then
  echo "dco: ${missing} of ${checked} commit(s) above have no Signed-off-by from their author." >&2
  echo "dco: fix with: git rebase --signoff ${base}  (then force-push the branch)" >&2
  exit 1
fi
echo "dco: ${checked} commit(s) signed off"

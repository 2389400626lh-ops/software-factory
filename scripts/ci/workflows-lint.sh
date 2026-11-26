#!/usr/bin/env bash
# Lints the GitHub Actions workflows with actionlint (and shellcheck, if installed).
# Locally, a missing actionlint skips with a hint. In CI (CI=true) it fails.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

if ! command -v actionlint > /dev/null 2>&1; then
  if [ "${CI:-}" = "true" ]; then
    echo "workflows: actionlint is not on PATH. Run scripts/ci/install-actionlint.sh first." >&2
    exit 1
  fi
  echo "workflows: skipped locally, actionlint is not installed"
  echo "workflows: install it with scripts/ci/install-actionlint.sh (or brew install actionlint)"
  exit 0
fi

actionlint
# The example workflow a repository copies to run the factory's gates (action/README).
actionlint action/examples/*.yml
# The release workflow stays here until the owner activates it.
if [ -f scripts/release/github-release.yml ]; then
  actionlint scripts/release/github-release.yml
fi
echo "workflows: ok"

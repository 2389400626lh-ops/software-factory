#!/usr/bin/env bash
# Secret scan: gitleaks over the full git history of this checkout.
# History matters because the repo will be public. A key committed and then
# deleted is still a leaked key.
#
# Locally, a missing gitleaks skips the scan with a hint. In CI
# (CI=true, set by GitHub Actions) it fails instead.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if ! command -v gitleaks > /dev/null 2>&1; then
  if [ "${CI:-}" = "true" ]; then
    echo "secrets: gitleaks is not on PATH. Run scripts/ci/install-gitleaks.sh first." >&2
    exit 1
  fi
  echo "secrets: skipped locally, gitleaks is not installed"
  echo "secrets: install it with scripts/ci/install-gitleaks.sh (or brew install gitleaks)"
  exit 0
fi

# Scan the history of the checked-out commit only. Local clones also hold unmerged task
# branches (and their worktrees), which are reviewed when they merge, not before.
gitleaks git --redact --exit-code 1 --log-level warn --no-banner --log-opts="HEAD" "$root"
echo "secrets: no leaks found in git history"

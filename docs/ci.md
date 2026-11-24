# CI

CI lives in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml). Every job runs one script, and `bun run ci` runs the same scripts in the same order on your machine. If CI fails and `bun run ci` passes (or the other way round), that's a bug in this setup, so report it.

## Jobs

| Job | What it checks | Runs | Script or command |
| --- | --- | --- | --- |
| `detect` | Which hooks apply (below) | always | `scripts/ci/detect-hooks.sh` |
| `workflows-lint` | Syntax and expressions in the workflow files (actionlint) | always | `scripts/ci/workflows-lint.sh` |
| `secret-scan` | Secrets in the full git history (gitleaks, pinned) | always | `scripts/ci/secret-scan.sh` |
| `lint` | Biome over the whole repo | always | `bun run lint` |
| `typecheck` | TypeScript for the workspaces and for `scripts/ci` | always | `bun run typecheck`, `bun run typecheck:ci` |
| `ui-check` | Every affectUI Pro file carries the license notice | always | `bun run ui:check` |
| `test-node` | Vitest on Node 24 | always | `bun run test` |
| `test-bun` | The same tests under Bun's own runner | always | `bun run test:bun` |
| `web-build` | `apps/web` builds with Vite | always | `bun run web:build` (`cd apps/web && bunx vite build`) |
| `license-check` | Every installed dependency has an allowed license | always | `bun run license:check` |
| `store-postgres` | Store tests against a Postgres service container | hook | `scripts/ci/store-postgres.sh` |
| `factory-binary` | The compiled `factory` binary runs | hook | `scripts/ci/factory-binary-smoke.sh` |
| `factory-net` | `gofmt`, `go vet` and `go test` for `go/factory-net` | hook | `scripts/ci/factory-net-test.sh` |
| `dco` | Every commit in a pull request has a DCO sign-off from its author | pull requests | `scripts/ci/dco-check.sh` |
| `ci-passed` | Fails if any job above failed or was cancelled | always | inline `jq` check |

Branch protection on `main` requires `CI passed` (from GitHub Actions), not each job. A job skipped by design (a hook that doesn't apply yet, or `dco` on a push) counts as passed.

Setup shared by the jobs lives in [`.github/actions/setup-workspace`](../.github/actions/setup-workspace/action.yml): Node 24 from `.nvmrc`, Bun 1.4.5, a cache of Bun's install cache keyed on `bun.lock`, and `bun install --frozen-lockfile`.

The workflow runs on pushes to `main` and on every pull request. Its `permissions` are `contents: read`. A new run cancels the run it supersedes for the same PR or branch. No job uses a secret.

## Hooks

A hook is a check for code that other tasks are still building. It switches on when its code exists, which `scripts/ci/detect-hooks.sh` decides.

| Hook | Switches on when | Needs | Status |
| --- | --- | --- | --- |
| `store_postgres` | `packages/store/package.json` exists (P0-02) | `SF_TEST_POSTGRES_URL`, set by the job's Postgres service | off |
| `factory_binary` | `packages/cli/package.json` exists (P0-11) | entry at `packages/cli/src/index.ts` (override with `FACTORY_ENTRY`) | off |
| `factory_net` | `go/factory-net/go.mod` exists (P0-07) | Go from `go/factory-net/go.mod` | off |

Locally, a hook whose code exists but whose input is missing (no `SF_TEST_POSTGRES_URL`, no `gitleaks`) is skipped with a message. In CI the same gap fails the job, because CI sets `CI=true`.

### Adding a hook

1. Pick the marker: a file or directory that exists only once the feature exists. Add a line to `scripts/ci/detect-hooks.sh`.
2. Write `scripts/ci/<name>.sh`. Start with `cd` to the repo root, then exit 0 with a `skipped` message when the marker is missing. Then run the real checks. Run them under `bun` or `bunx`, which are available in every job.
3. Add a job to `ci.yml`: `needs: detect`, `if: needs.detect.outputs.<key> == 'true'`, the setup action, and the script. Add the job to the `needs:` list of `ci-passed`.
4. Add the step to `STEPS` in `scripts/ci/run-ci.ts` with `hook: "<key>"`, so `bun run ci` runs it too.
5. Update the table above.

Keep the hook's inputs (service URLs, tokens) in the job's `env:`. Never put a real credential there.

## Running locally

Prerequisites:

```sh
source ~/.nvm/nvm.sh && nvm use   # Node 24, as CI uses
bun install
```

Then:

```sh
bun run ci                      # every step, in CI order; exit 1 if any step failed
```

`bun run ci` runs every step even after a failure, so you get the full list. A summary prints at the end.

To run one piece:

| Command | Does |
| --- | --- |
| `bun run lint` | Biome check (`bun run format` writes the fixes) |
| `bun run typecheck` / `bun run typecheck:ci` | TypeScript for the workspaces / for `scripts/ci` |
| `bun run ui:check` | affectUI Pro notices |
| `bun run test` / `bun run test:bun` | Vitest on Node / `bun test` |
| `bun run web:build` | Vite build of `apps/web` |
| `bun run license:check` | Licenses of installed packages (after `bun install`) |
| `bun run secrets:scan` | gitleaks over the git history (needs gitleaks, see below) |
| `bun run workflows:lint` | actionlint over the workflows (needs actionlint, see below) |
| `bash scripts/ci/store-postgres.sh` | Store tests, with `SF_TEST_POSTGRES_URL` set |
| `bash scripts/ci/factory-binary-smoke.sh` | Compile and smoke-test `factory` |
| `bash scripts/ci/factory-net-test.sh` | Go checks for `go/factory-net` |

### Tools that aren't in the repo

`secrets:scan` and `workflows:lint` need pinned binaries. Install them without root:

```sh
bash scripts/ci/install-gitleaks.sh      # into ~/.local/bin (GITLEAKS_INSTALL_DIR to change)
bash scripts/ci/install-actionlint.sh    # into ~/.local/bin (ACTIONLINT_INSTALL_DIR to change)
```

Both check the release archive against a SHA-256 pinned in the script. They cover Linux x64 and macOS arm64. Homebrew's `gitleaks` and `actionlint` also work.

### Postgres for the store hook

Once `packages/store` exists, point the hook at a database you own:

```sh
SF_TEST_POSTGRES_URL=postgres://factory:<your-local-password>@127.0.0.1:55432/factory_test bun run ci
```

Use the port range for your task from `docs/phase-0/plan.md`. Never put a real password in a committed file.

## Pinned versions

- Actions are pinned by commit SHA, with the tag in a trailing comment. Current pins: `actions/checkout` v7.0.1, `actions/setup-node` v7.1.0, `actions/setup-go` v7.1.0, `actions/cache` v6.1.0, `oven-sh/setup-bun` v2.2.0. They were resolved from the tags on 2026-11-24.
- Bun is pinned to 1.4.5, the same as `packageManager` in `package.json`. Node comes from `.nvmrc`.
- gitleaks 8.30.1 and actionlint 1.7.12, each checked against a SHA-256 in its install script.
- The Postgres service is `postgres:17-alpine`, pinned by digest.

To bump an action, resolve the new tag to its commit, update the SHA and the comment, and run `bun run workflows:lint`. To bump gitleaks or actionlint, update the version and both checksums in the install script (take them from the release's checksums file).

## Licenses

`license:check` reads the `license` field of every package under `node_modules`, including nested copies. It allows MIT, Apache-2.0, BSD-2/3-Clause, ISC, 0BSD, MIT-0, CC0-1.0, Unlicense, BlueOak-1.0.0, Python-2.0 and MPL-2.0. An `OR` expression passes if any side is allowed, and an `AND` only if both are. Three kinds of result fail:

- **incompatible**: GPL, LGPL, AGPL, SSPL, BUSL, non-commercial Creative Commons, and similar.
- **review**: any other license not on the allow list.
- **unknown**: no license field at all.

To accept a package after a review, add it to `EXCEPTIONS` in `scripts/ci/license-check.ts` with the reason. The list is empty today.

Vendored code is not in `node_modules`. The affectUI components in `apps/web/src/components/ui/` are covered by [`THIRD_PARTY.md`](../THIRD_PARTY.md). The check fails only if that directory exists and `THIRD_PARTY.md` doesn't list it.

## Secrets

Nothing in CI needs a secret. The affectUI key is never used in CI: the Pro components are committed, and `ui:check` only verifies their notices. The Postgres password in the workflow belongs to a throwaway service container that is destroyed after the job.

Secret scanning runs in its own job with full history (`fetch-depth: 0`), because a key committed and later removed still leaks.

## What was verified and what wasn't

Verified locally on macOS arm64, Node 24.22.3, Bun 1.2.15:

- `bun run ci` ends with every step passing, and the hooks skipped because their code doesn't exist.
- `actionlint` (pinned 1.7.12) reports no problems in `ci.yml` or in the composite action.
- The store, factory-binary and factory-net hooks run their real checks against throwaway fixtures, then the fixtures were removed. The factory-binary fixture showed a macOS signature issue, now handled.
- `gitleaks` 8.30.1 scans the full history with no findings.
- The Postgres service image starts and passes the `pg_isready` health check used in the job.

Not verified:

- ~~The workflow has not run on GitHub Actions.~~ It has run on every push to `main` since 2026-11-24, including the Postgres service and the `ci-passed` check.
- The Linux install paths of gitleaks and actionlint have only been checked against their published checksums, not run on a Linux machine.
- The license check has not been run against a package set with a real GPL dependency. Its logic was checked with probes only.

## Open questions

1. **Postgres env var name.** The hook reads `SF_TEST_POSTGRES_URL`. P0-02 may prefer another name. If it changes, update `store-postgres.sh` and the job's `env:` together.
2. **Postgres port in CI.** The job binds the service to `127.0.0.1:5432`. Locally the plan's range is 55432. The two don't need to match, because the URL comes from the job.
3. **`factory` entry point and smoke check.** The default entry is `packages/cli/src/index.ts`, and the smoke test only runs `--help`. P0-11 should replace that with real commands such as `validate examples/`, and say whether `--help` should exit 0.
4. **Go integration tests.** The `factory-net` hook runs unit tests only. Tests that need Docker or Headscale should get their own job with their own switch.
5. ~~**MPL-2.0 is allowed.**~~ Confirmed by the owner on 2026-11-24. `lightningcss`, pulled in by Vite, is MPL-2.0, file-level copyleft that we use unmodified.
6. **License check reads `node_modules`, not `bun.lock`.** It depends on `bun install` having placed every package. A lockfile-based check would be stricter; it would need a tool that reads `bun.lock`.
7. **macOS binary re-sign.** `factory-binary-smoke.sh` ad-hoc re-signs the compiled binary on Darwin, because Bun 1.2.15's output was SIGKILLed on this machine. ADR-0007 found Bun 1.4.5 fixes it, and the repo now requires 1.4.5; the re-sign stays as a harmless fallback. CI runs on Linux, so this is local-only.
8. **Dependency updates.** No Dependabot or Renovate config is in place. Action SHA pins will go stale until one exists. That config is outside this task's lane.
9. ~~**Branch protection.**~~ Done on 2026-11-24: `main` requires `CI passed`. Admins can still push directly in an emergency.

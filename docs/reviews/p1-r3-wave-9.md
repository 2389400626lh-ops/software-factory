# P1-R3: integration review of Wave 9 (release 0.1 groundwork)

**Reviewer:** GPT-6.2 Astra, 2026-11-25. **Reviewed:** `main...phase-1/wave-9` at `94fe559`, 69 files.

The review was read-only. It ran no Docker suites, no live model or forge calls, and no release.

**Verdict:** hold the release PR until the high findings are fixed.

**Findings:** 4 high, 10 medium and 4 low. The fix tasks were P1-F11 (GPT-6.2 Sol), P1-F12 (GPT-6.2 Astra), P1-F13 (Fable 5.2) and P1-F14 (Sonnet 5.5), plus lead commits.

## High

| # | Finding | Fix | Where |
|---|---|---|---|
| H1 | **Auto-merge could land a commit nobody approved.** `expectedHeadOid` guards only the request that enables auto-merge. A later push by a writer that then passes CI can be merged by GitHub. | P1-F11 removes the auto-merge path. When checks are pending, the effector returns `checks_pending`. The engine re-requests the direct merge with the approved SHA every 60 s for up to 60 minutes, the wait survives a restart, and it doesn't use the effect-retry budget. An auto-merge found enabled is turned off. The fake forge now models GitHub as it really is. An end-to-end test moves the head during the wait: nothing merges, and the run fails `head_moved`. | `packages/effectors/src/merge.ts`, `packages/workflow/src/decide.ts`, `packages/cli/test/agent-forge.ts`, `up-agents.test.ts` |
| H2 | **The compiled binary loaded the project's `.env` and `bunfig.toml`.** Bun's standalone autoload is on by default, so a project could set, for example, the model proxy's upstream. | P1-F12 turns off both autoloads in both CLI builds. The packaged smoke test runs in a directory with a hostile `.env` and `bunfig.toml`. | `scripts/release/build.ts`, `packages/cli/scripts/build.ts`, `scripts/release/smoke.ts` |
| H3 | **A partial install trusted executables and web assets from the current project,** found by walking up from the current directory. | P1-F12: a compiled binary resolves its companions from its own install prefix only. A missing one is a clear error, and explicit overrides (`--web-dir`, `FACTORY_NET_BIN`) still work. A smoke case runs a partial install inside a fake checkout. | `packages/cli/src/install-paths.ts`, `up.ts`, `up-git-proxy.ts` |
| H4 | **The source-mode gateway build hint used relative paths,** so run from a managed project it could build that project's Dockerfile under the trusted tag. | P1-F12 prints shell-quoted absolute `-f` and context paths. A test runs it from another directory, with a space and an apostrophe in the path. | `packages/cli/src/up-docker-gateway.ts` |

## Medium

| # | Finding | Fix | Where |
|---|---|---|---|
| M1 | **Release provenance depended on a tag that can move.** | P1-F12: the inactive workflow requires the tagged commit to be on `main`'s history, rechecks that the tag still points at the built SHA before drafting, and moves attestation to its own job. `docs/release.md` asks the owner to protect `v*` tags before activating it. | `scripts/release/github-release.yml`, `docs/release.md` |
| M2 | **Local-only files could get into archives and the runner image's build.** | P1-F12: the gateway is staged from four named files, and the runner image's context admits only manifests and `bun.lock`. Tests check the exact archive inventory and that an untracked file stays out. The lead added those tests to CI's `release-build` job. | `scripts/release/build.ts`, `action/runner/Dockerfile.agent` and its `.dockerignore`, `scripts/release/packaging.test.ts`, `ci.yml` |
| M3 | **The dogfooding policy left approval and release controls editable.** | P1-F14 protects `CODEOWNERS`, `docs/CODEOWNERS` and `scripts/release/**`. A test runs the real `protected_paths` gate over representative paths, including `bun.lock`. | `.factory/policy/protected-paths.txt`, `packages/cli/test/dogfood-config.test.ts` |
| M4 | **Pending-check detection could fail a healthy PR for good** (English-only messages, 100 contexts at most). | P1-F11 reads the structured state on any ambiguous 405, follows every page of required contexts, and keeps an indeterminate read retryable. There are fixtures for several checks, a failure on page two, and a pending commit status. | `packages/effectors/src/merge.ts` |
| M5 | **`--prices` missed estimates, and a restart reset the proxy's budget.** | P1-F14: the estimator gets the enforced price table. After a restart, a run's token carries only the remaining allowance, in dollars and in tokens. | `packages/cli/src/up-agents.ts`, `up-model-proxy.ts` |
| M6 | **Setup exclusions lost information.** | P1-F13: exact patterns built from bytes; a path with a line break fails setup; the directory fallback stages the agent's own files exactly. | `packages/agent-stage/src/setup.ts`, `git.ts`, `executor.ts` |
| M7 | **The DCO hook didn't guarantee the pushed history passes DCO.** | P1-F13 checks every non-merge commit at the push boundary with `dco-check.sh`'s rule. An unpushed bot commit is rewritten with only its trailer added. Another author's commit, or a pushed or GPG-signed one, fails `sign_off_missing`. Tests run the real `dco-check.sh`. | `packages/agent-stage/src/sign-off.ts` |
| M8 | **`validate` and `simulate` rejected the embedded default agents.** | P1-F14: the reference check follows the shared loader. A missing custom agent and a malformed override are still errors. | `packages/cli/src/checks/agents.ts` |
| M9 | **The first dogfooding issue would stop at `fail_to_pass`.** | P1-F14 recommends a small bug with a regression test, and documents the docs-only case. | `docs/dogfooding.md` |
| M10 | **The quickstart put the model key in shell history.** | P1-F14 uses `read -rs`, or a password manager's wrapper. | `docs/quickstart.md`, `docs/dogfooding.md` |

## Low

| # | Finding | Fix |
|---|---|---|
| L1 | **The docs named recovery actions the engine refuses.** | P1-F14 checked every action against the code: guide, re-run, waive, or cancel after a gate failure; budgets are pinned at run start; closing the PR stops a pending merge. |
| L2 | **The documented price table caused a startup warning.** | P1-F14 adds a `"*"` fallback, and explains the warning. |
| L3 | **`simulate` could name the wrong repository.** | P1-F14 matches only issue sources, by the selected workflow's name and version. |
| L4 | **Two diagnostics could show input fragments.** | P1-F13 drops a partial first line before redaction. P1-F14 reports a bad price file by line and column, without excerpts. |

## Found during the fixes
- **The daily budget isn't enforced** (`budgets.daily`). Nothing in `factory up` reads it; budget admission arrives in Phase 2 (P2-08 and P2-40). The lead removed the claims from `init`'s comment, this repository's `.factory/factory.yaml`, the quickstart and the runbook, and `CHANGELOG.md` lists it as a known limitation.
- **In solo mode, nobody can waive or settle a gate on their own issue.** Only the owner may waive, and separation of duties refuses the owner as the requester. This is listed in `CHANGELOG.md`, and needs a product decision.
- **`validate` skips agent checks** for a workflow that declares agent stages without extending the built-in template and has no `agents/` directory. This is older than Wave 9 and is still open.

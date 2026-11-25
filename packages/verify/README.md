# @agentrail/verify

Verify-only mode (architecture plan §5.5, Milestone 1a "Verify"): the factory's gates on a pull request that any agent or person opened, with the result on the PR as a check run, the evidence card.

`createPullRequestVerifier(deps)` is the one implementation of `VerifyPullRequest` (`src/contract.ts`, owned by the lead). Three callers share it: `factory gate run --pr N`, the GitHub Action in [`action/`](../../action), and `factory up`'s PR poller (P1-13).

```ts
import { baseConfigLoader, createPullRequestVerifier, sourceVerifyLog } from "@agentrail/verify";

const verify = createPullRequestVerifier({
  github,                                   // @agentrail/github client; checks: write to publish
  loadConfig: baseConfigLoader(loadFactoryConfig, { localRepo, gitAuth }),
  log: sourceVerifyLog(coreSource),         // or memoryVerifyLog() in tests
  verifier: { isolation: "docker", gitAuth },
});
const result = await verify({ repo: "acme/web", number: 913 }, { signal });
```

## The pipeline, step by step

1. **Read the PR.** Its state first: a closed or merged PR is `skipped: closed`. Then `readPullRequest` (packages/github) builds the `Change` and its `ChangeReader`. A draft is `skipped: draft`. When the caller passes `target.headSha` (the poller passes what it saw) and the head has moved, it is `skipped: head_moved`.
2. **Ids** (`src/ids.ts`, the shared identity rules): the work item is `w_<32 hex>` and the one verify-only run is `r_<32 hex>`, both from `sha256("<host>/<owner>/<name>#<number>")`. A laptop and an Action give the same ids, so imported ledger entries merge. The work item is attached to the `Change`, so `dedupe` and `changed_files_match_intent` can see it.
3. **Read the run so far** (`src/state.ts`) from `deps.log`, before any configuration is fetched (the artifact hash covers the base commit, so a verified head was verified under this base's configuration): its status, artifact versions, completed passes, waivers and inconclusive decisions. A head that already has a completed pass is `skipped: already_verified`, unless `options.rerun` is set (`[]` re-runs every gate; `["tests"]` re-runs that gate and reuses cached results for the rest). A run that already ended (merged or closed) is an error: a reopened PR needs a new run.
4. **Load `.factory/` from the base revision, never the head** (`deps.loadConfig`). `baseConfigLoader` copies `.factory/` at `change.base.sha` into a temporary directory, from a local repository that already has the commit (an Actions checkout) or by a shallow fetch of that one commit from the clone URL, with Git's ambient configuration, prompts and redirects off. Only regular files are written. `factory gate run` parses the directory with `factory validate`'s own loader (`packages/cli/src/gate-config.ts`: schemas, references, CEL, `extends:`); a base that doesn't validate is an error, never a weaker gate set. No `.factory/` at the base is `skipped: no_matching_source`.
5. **Match intake** (`src/intake.ts`): the sources with `type: github.pull_request`, in order. A PR matches on any listed label (case-insensitive) or any author glob (`*`, `?`; `[bot]` is literal). A source with neither list matches every PR. Admission is per source over `intake.admission`: `ignore_bots` defaults to true, so agent PRs need `ignore_bots: false`. `requester_roles` is not checked for PRs (verifying writes only a check run, and adding a label already needs triage access). A source with `when` or an unknown filter field is skipped, with the reason in the detail. No match is `skipped: no_matching_source`; a match that admission turns down is `skipped: admission_rejected`.
6. **Resolve the workflow** (`src/resolve.ts`): `name` or `name@version` (highest version without one). A verify workflow has exactly one stage, of kind `gate`. Each gate name resolves to the workflow's inline `spec.gates` first, then `.factory/gates/<name>.yaml`; `resolveGate` (packages/gates) gives its definition digest and timeout (the spec's, else the engine default of 10 minutes). The runner is the stage's, then the workflow's `defaults.runner`, then factory.yaml's; every runner named must exist.
7. **Lifecycle up to `verifying`**, appended in one go:
   - first time only: `work_item.created` (requester = the PR author, `bot` or `user`; source `github.pull_request`) and `run.created` (template pinned by name, version and digest; `configDigest` over the workflow, its gates and runners);
   - a new head: `artifact.recorded` (`change`, `git/pull_request`, the PR's git pointer; `supersedes` the previous version);
   - `run.status_changed` → `verifying` (`verify_only` the first time, `new_artifact_version` after a push, `rerun` for the same head), unless it is already `verifying`;
   - `stage.started` (`kind: gate`, runner, isolation). Each verification is one attempt of the stage.
8. **Check run** "Factory gates" started `in_progress` on the head SHA (`deps.checkRuns`, default on). If GitHub refuses (no `checks: write`, a fork's read-only token), the verification goes on and `onWarning` says so.
9. **Gate pass**: `runGatePass` with `trigger: verify_only`, the recorded waivers and decisions, and every evaluator (`src/evaluators.ts`):
   | Tier | Kinds | From |
   |---|---|---|
   | static | `builtin.protected_paths`, `builtin.diff_limits`, `builtin.dedupe`, `builtin.changed_files_match_intent`, `policy` | @agentrail/gates; dedupe's lookup is "one run per PR" |
   | execution | `command`, `builtin.fail_to_pass`, `builtin.secret_scan` | @agentrail/verifier, Docker by default, `local` on request |
   | external | `builtin.required_checks`, `external_check` | @agentrail/github |
   | judge | `llm_judge` | @agentrail/judge, only when `deps.judge` (model catalog + model-proxy access) is given |

   Without `deps.judge`, `llm_judge` gates get an evaluator that returns `error` ("No judge model is configured"): an advisory judge is recorded and doesn't block; a soft_mandatory one fails closed. Every `gate.*` event is appended before the next one is made; if the log refuses one, the pass stops.
10. **Lifecycle after the pass**: `stage.completed` (not for an inconclusive pass, which waits on a person), then `run.status_changed` from `verifying`:

    | Pass outcome | Status | Reason | Waiting on |
    |---|---|---|---|
    | satisfied | `awaiting_approval` (the approval is a person merging on GitHub) | `gates_satisfied` | `deps.maintainers` |
    | failed | `blocked`, `blocked.gate` = the gate it stopped at | `gate_failed` | the PR author |
    | error | `blocked` | `gate_error` | `deps.maintainers` (the workflow maintainer owns a broken gate) |
    | inconclusive | `awaiting_input` | `gate_inconclusive` | `deps.maintainers` |

    The deadline is `waitingDays` (7) out. `change.resolved` ends the run (merged → `succeeded`, closed → `rejected`); the poller (P1-13) or an Action on `pull_request: closed` writes it.
11. **Evidence card** (`src/card.ts`): the pass's rows bound to the artifact hash, the files with protected ones marked, the diff stat, cost and time, validated against `evidence-card.schema.json`. `evidenceHash` uses the server projection's rule, so the check run and the web app name the same card. `finishCheckRun` publishes it with annotations; `onEvidenceCard` hands it to the caller.

Every event the pipeline appends validates against `events.schema.json`: `memoryVerifyLog` refuses one that doesn't, and `sourceVerifyLog` appends through `coreSource`, which validates too. Appends carry idempotency keys (`verify:<run>:…`, `verify:<pass>:…`), so a retried append is a no-op.

`VerifyResult` is `{ ok: false, error }` only for infrastructure trouble (GitHub unreachable, a base `.factory/` that doesn't validate, a broken workflow, a pass the log stopped). Failing gates are `verified` with `outcome: "failed"`.

## What a repository adds

`.factory/factory.yaml`, an intake source:

```yaml
intake:
  sources:
    - id: verify_prs
      type: github.pull_request
      filter:
        labels: ["factory:verify"]
        authors: ["claude[bot]", "copilot-swe-agent[bot]"]
      admission: { ignore_bots: false }
      workflow: verify.pull-request
```

`.factory/workflows/verify.pull-request.yaml`, one gate stage: see [`examples/workflows/verify.pull-request.yaml`](../../examples/workflows/verify.pull-request.yaml) (protected paths, diff limits, secret scan, tests, fail-to-pass, required checks, an advisory judge). A runner for the execution gates, such as [`examples/runners/factory-ci.yaml`](../../examples/runners/factory-ci.yaml) (Bun 1.4.5 and Node 24, built from [`action/runner/Dockerfile`](../../action/runner/Dockerfile) with both base images pinned by digest). Runner images need Python 3.12+ (the sandbox's process wrapper).

## `factory gate run`

```sh
factory gate run --pr 913 [--repo acme/web] [--ledger-out ledger.jsonl] [--state-dir .factory-local] \
  [--isolation docker|local] [--head <sha>] [--rerun] [--app <slug>] [--json]
```

- `--repo` defaults to the `origin` remote of the repository you're in.
- Auth: `GITHUB_TOKEN` against `GITHUB_API_URL` (default `https://api.github.com`; `GITHUB_SERVER_URL` names the web host). An Actions token can create check runs with `checks: write`. Without it, a GitHub App stored by `factory github-app create` (P1-11's credential store); `--app` picks one when several are stored. Git fetches get the same token as `Basic x-access-token:…`, and only for the forge's own origin; it never enters the sandbox.
- Events go to `--state-dir`'s SQLite store (the `factory up` one), else an in-memory store that is gone when the command ends. With a state directory, evidence goes to `<state-dir>/evidence/sha256-<hex>`.
- `--ledger-out` writes the run's ledger entry as JSONL (`exportJsonl`). When `GITHUB_RUN_ID` is set, its provenance is `{ kind: "github_action", repo, workflowRunId, workflowRunAttempt, url }` and the node is `gha-<run id>-<attempt>`.
- With `GITHUB_STEP_SUMMARY` set, the evidence card is also written to the job summary.
- The judge is wired only when `FACTORY_JUDGE_PROXY_URL`, `FACTORY_JUDGE_PROXY_TOKEN` (a model-proxy run token, never a vendor key) and `FACTORY_JUDGE_CATALOG` (JSON: `[{"vendor":"openai","model":"gpt-6.2"}]`) are all set.

| Exit code | Meaning |
|---|---|
| 0 | Satisfied, or skipped (no matching source, admission, draft, closed, head moved) |
| 1 | A mandatory gate failed: the change is wrong |
| 2 | Usage: a bad command line, no repository, no credentials |
| 3 | A gate kept erroring, a mandatory gate is inconclusive, or verification itself failed |

An `already_verified` head exits with its earlier outcome's code, so re-running a job doesn't turn a red check green.

`factory ledger import <file> [--state-dir <dir>]` imports such a file into the local store (default: the `factory up` state directory) as `ledger.entry_imported` events on the `ledger:import` stream, through `planImport`: only entries that change the ledger are appended, keyed by their content, so importing a file twice changes nothing. Bad lines are reported and skipped (exit 0); a file with nothing readable exits 1.

## The GitHub Action

[`action/action.yml`](../../action/action.yml) is a composite action: it sets up Bun 1.4.5, installs this repository's workspace, optionally builds the runner image (`runner-dockerfile`), runs `factory gate run --pr <the triggering PR>` with `GITHUB_TOKEN`, exposes the exit code as `outputs.exit-code`, and uploads the ledger JSONL as the artifact `factory-ledger-<pr>-<run id>-<attempt>` (also on failure). Actions are pinned by commit SHA with the tag in a comment.

[`action/examples/factory-gates.yml`](../../action/examples/factory-gates.yml) is the workflow a repository copies. It uses `pull_request_target`, so the workflow, the checkout and the action come from the base branch and a PR can't edit the job that judges it; permissions are `checks: write` and reads. Don't add steps that check out or run the PR's head there, and don't use `isolation: local` with that trigger.

## Security rules

- **Configuration from the base.** `.factory/` is read at `change.base.sha` and nowhere else; the head's `.factory/` is never parsed. A PR that edits `.factory/` is verified with the base's gates, and the default `protected_paths` set includes `.factory/**`. The judge reads its rubric at the base too (packages/judge).
- **No credentials in the verifier sandbox.** The GitHub token is used by the host-side Git fetch (an `http.extraHeader` in the fetch's own environment) and the REST client. The Docker sandbox gets the tracked tree as a tar, with no Git metadata, no network (`--network none`) and only the runner's own environment. Local isolation passes only `PATH`, but runs on the host: use it for trusted code or a throwaway CI machine only.
- **Fail closed.** A base `.factory/` that doesn't validate, a workflow that isn't one gate stage, a gate or runner that doesn't exist, or an intake rule this version can't read is an error or a non-match, never a pass. A gate kind without an evaluator fails closed in the engine.
- **One writer per run.** Pass ids are `<run>.p<n>` from the log, so two verifiers on the same run at once would collide; callers serialize per PR (the poller does).

## Tests

```sh
bunx vitest run packages/verify packages/cli/test/gate.test.ts
bun test packages/verify packages/cli/test/gate.test.ts
CI=true bunx vitest run packages/verify/test/docker.test.ts   # Docker required
docker ps -a --filter name=sf-p1-12- --format '{{.Names}}'     # nothing left behind
```

- `pipeline.test.ts`: the real engine and the local verifier against the fake GitHub and a local fixture repository. A labeled PR passes, with a successful check run, the exact lifecycle event sequence (each validated against the catalog) and a pending verify-only ledger entry; a protected path fails and blocks as `gate_failed`; a PR that edits `.factory/` to drop a gate is verified with the base's gates; unmatched, admission-rejected, draft, closed and moved-head PRs are skipped and record nothing; a re-run is `already_verified` unless `rerun`; a push is a new artifact version that supersedes the first; a base without `.factory/` is skipped and a broken workflow is an error; an advisory judge without a model is an error that doesn't block; a refused check run is a warning.
- `docker.test.ts`: the same pipeline in Docker (`sf-p1-12-verifier-*` containers), a passing and a failing PR, no container left. It skips visibly without Docker and fails without it when `CI=true`.
- `intake-resolve.test.ts`, `git-tree.test.ts`: matching, admission, resolution, and reading the base tree (never the head, local or fetched, symlinks skipped).
- `packages/cli/test/gate.test.ts`: `factory gate run` with validate's real loader: exit codes 0, 1, 2, 3, the ledger file with Action provenance, the job summary, a state directory (`already_verified` keeps the earlier code, `--rerun` re-verifies), the repo from the origin remote, App credentials, and the `factory ledger import` round trip (twice is once, a bad line is reported).

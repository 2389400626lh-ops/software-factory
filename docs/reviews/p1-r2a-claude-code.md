# P1-R2a review of Milestone 1b

Reviewed the Claude-written workflow and core changes, agent stage and harness changes, approvals, issue and cron intake, CLI assembly and commands, and agent-run verification adapters at `c91869b4f2dbd2403401556d2aea701ca62952e6`. The review used the Wave 8 contracts, the Milestone 1b and Wave 6–7 decisions, the architecture and ADR-0011. GPT-6.2 Astra, 2026-11-25.

## Summary

**Hold the live agent run.** The default workflow can accept weaker evidence of human review than its pinned policy requires. A retried attempt can replace a commit already pushed, and an acknowledged cancellation can precede the first external write for that run. Even when review succeeds, the default template tries to merge a draft that nobody has marked ready.

There are **11 high, 10 medium and 1 low findings**. All 22 regression tests failed at their intended assertions on Node 24.22.3 and Bun 1.4.5. Each high and medium finding has a checked-in skipped test. RISK-01 has two because the failure crosses the change reader and the workflow.

## Findings

| ID | Severity | Finding |
|---|---|---|
| APR-01 | high | The coordinator drops the approval channel, offered decisions and quorum order |
| ID-01 | high | The forge credential holder can appear on both sides of an approval |
| BIND-01 | high | A review of one Git head attests to every artifact in a compound approval |
| REV-01 | high | A superseded GitHub approval can close review |
| RISK-01 | high | Unavailable change statistics select the ordinary review policy |
| PATH-01 | high | Moving a file drops its old path from risk and reviewer selection |
| INT-01 | high | Issue admission checks the author of a removed trigger |
| LEASE-01 | high | A worker can enter the executor after another worker acquires its lease |
| AGT-01 | high | Redelivering the first attempt can overwrite work it already pushed |
| FX-01 | high | A canceled run can open its draft PR after restart |
| FLOW-01 | high | The built-in workflow asks GitHub to merge a draft PR |
| REC-01 | medium | A durably satisfied gate pass can become a gate error on restart |
| RERUN-01 | medium | An explicit rerun of all gates can reuse cached results |
| APR-04 | medium | High-risk review accepts approval without its required reason |
| RPL-01 | medium | Replay reports success when a workflow run's live projection is missing |
| REV-02 | medium | An unchanged first review page hides new reviews on later pages |
| APR-02 | medium | Configured autonomy never reaches the live approval policy |
| APR-03 | medium | Escalation targets the original reviewers instead of the configured backup |
| INT-02 | medium | Changing an issue title can leave a matching issue permanently ignored |
| CRON-01 | medium | A weekday step can admit daily runs |
| DIFF-01 | medium | Tab-containing filenames lose their line counts |
| CRED-01 | low | The development forwarder omits a required placeholder check |

## Findings in detail

### APR-01 · high · The coordinator drops the approval channel, offered decisions and quorum order

The shipped high-risk policy requires web review. When processing a decision, the workflow reconstructs the open approval from its projection and omits `channels`, `decisions` and `order`. The policy engine checks these restrictions only when supplied. The identity, quorum count and hash checks still run. [Shipped policy](../../packages/workflow/templates/dev.issue-to-pr.yaml#L135) · [Decision state](../../packages/workflow/src/decide.ts#L1325) · [Policy checks](../../packages/approvals/src/policies.ts#L390) · [Existing reducer](../../packages/approvals/src/reduce.ts#L62)

An ordinary web approval in a web-only, sequential policy reached the decision adapter with all three fields missing. The probe recorded the input and refused the decision. Rebuild decision state with the pinned policy, including after restart, and use that same state for previews and commits. [Review test](../../packages/workflow/test/review/p1-r2a-workflow.test.ts#L25)

### ID-01 · high · The forge credential holder can appear on both sides of an approval

In GitHub user-token mode, the CLI represents the authenticated login as a bot. GitHub reviews by that same account arrive as a user. The exclusion key includes principal kind, so the factory account and last pusher can remain eligible for human review under their user identity. This also affects a solo policy that explicitly excludes the pusher. [Token identity](../../packages/cli/src/up-agents.ts#L717) · [Review identity](../../packages/approvals/src/github-review.ts#L92) · [Principal key](../../packages/approvals/src/principal.ts#L7) · [Roster filter](../../packages/approvals/src/policies.ts#L197)

The policy fixture gives the factory and last pusher the same service-account login as a configured human approver. The eligible roster contains both that account and the independent reviewer. The web decision path uses the same kind-sensitive identity check. Carry the authenticated forge account identity through approval resolution and exclude aliases of that specific account from the human roster. [Web decision check](../../packages/workflow/src/decide.ts#L1317) · [Review test](../../packages/approvals/test/review/p1-r2a-policy.test.ts#L30)

### BIND-01 · high · A review of one Git head attests to every artifact in a compound approval

The review bridge selects the first bound Git change. The mapper verifies the review's commit ID against that head, then assigns the decision the entire current binding list. A separate plan or specification can therefore acquire a review for a digest that the forge review never identified. [Bound change selection](../../packages/cli/src/up-reviews.ts#L100) · [Head check](../../packages/approvals/src/github-review.ts#L85) · [Decision bindings](../../packages/approvals/src/github-review.ts#L101)

A recorded approval names a matching Git head and supplies no spec digest. With both `change` and `spec` bound, the mapper returns a decision for both. Accept this channel only when it can establish every bound digest, or direct the reviewer to a surface that displays and records all of them. [Review test](../../packages/approvals/test/review/p1-r2a-bindings.test.ts#L5)

### REV-01 · high · A superseded GitHub approval can close review

The bridge sorts reviews by ascending ID and stops after the first accepted action. When the same reviewer approves and then requests changes on the same head between polls, both positions are known before dispatch. The older approval can satisfy a one-person quorum and close the stage. [Review ordering](../../packages/cli/src/up-reviews.ts#L92) · [Stop after acceptance](../../packages/cli/src/up-reviews.ts#L138)

The fixture returns both reviews in one response. The bridge forwards `approve` while the reviewer's current position is `request_changes`. Resolve each reviewer's effective position on the bound head, including dismissals, before applying any decision that can close the quorum. [Review test](../../packages/cli/test/review/p1-r2a-reviews.test.ts#L15)

### RISK-01 · high · Unavailable change statistics select the ordinary review policy

The production stats call supplies no abort signal. On a cold HTTPS fetch the Git adapter consults its authentication provider only if there is a signal. A private fetch can fail and return undefined. The workflow then classifies the submitted artifact with zero changed paths and lines, potentially retaining the low tier and its smaller review quorum. [Production call](../../packages/cli/src/up-agents.ts#L461) · [Credential lookup](../../packages/verify/src/git-change.ts#L212) · [Error result](../../packages/verify/src/git-change.ts#L372) · [Fallback](../../packages/workflow/src/decide.ts#L906)

One fixture observes zero credential-provider lookups on a cold loopback request. Another submits a real workflow change with unavailable statistics and observes the ordinary `review` policy. Give authenticated stats reads a bounded signal and persist the difference between an empty diff and an unreadable one. Retry or conservatively block classification until the input is known. [Review test](../../packages/verify/test/review/p1-r2a-change.test.ts#L9) · [Review test](../../packages/workflow/test/review/p1-r2a-workflow.test.ts#L87)

### PATH-01 · high · Moving a file drops its old path from risk and reviewer selection

The Git parser retains `previousPath` for renames. The stats adapter sends only the destination paths to CEL risk and CODEOWNERS resolution. Moving a file out of a directory can therefore omit the risk rule or owner for the removal. This is a separate consumer of the diff from the static protected-path gate. [Rename parser](../../packages/verify/src/git-change.ts#L105) · [Paths returned](../../packages/verify/src/git-change.ts#L363) · [Resolver inputs](../../packages/workflow/src/scheduler.ts#L487)

A real local Git rename from `old.md` to `new.md` reports one changed file and only `new.md` in the path list. Include both sides of each rename, deduplicate paths, and keep the changed-file count at one. [Review test](../../packages/verify/test/review/p1-r2a-change.test.ts#L35)

### INT-01 · high · Issue admission checks the author of a removed trigger

After matching a current label or assignment, intake looks up the latest historical addition for any configured trigger and uses that actor as requester. Removals do not clear previous additions. The recorded requester, the account whose permission is checked, and the principal later excluded from review can all be wrong. [Current match](../../packages/intake/src/work.ts#L239) · [Historical lookup](../../packages/intake/src/issues.ts#L102) · [Admission check](../../packages/intake/src/work.ts#L306)

Two writers add different matching labels. The second writer's label is removed. With only the first writer's label active, intake submits the second writer as requester. Reconcile additions and removals for the triggers present on the observation. Defer admission when the available history cannot establish the responsible actor. [Review test](../../packages/intake/test/review/p1-r2a-intake.test.ts#L10)

### LEASE-01 · high · A worker can enter the executor after another worker acquires its lease

The scheduler claims the lease, records the grant, and then awaits request preparation, including repository resolution. Renewal first becomes available inside the executor. A worker that loses its lease during preparation still starts the stage. Fencing its eventual outcome cannot undo work already performed in the sandbox or on its branch. [Lease claim](../../packages/workflow/src/scheduler.ts#L314) · [Preparation and executor entry](../../packages/workflow/src/scheduler.ts#L372) · [Outcome fence](../../packages/workflow/src/scheduler.ts#L410)

The fixture advances the clock during repository lookup and acquires the same lease for a replacement worker. The original worker still calls its executor once. Renew throughout preparation, verify the fence at executor entry, and propagate loss to cancellation and externally visible writes. [Review test](../../packages/workflow/test/review/p1-r2a-workflow.test.ts#L98)

### AGT-01 · high · Redelivering the first attempt can overwrite work it already pushed

A first implementation attempt can push before the coordinator commits its outcome. Redelivery with the same request and no feedback, resume bundle or answer starts again from the base. Its unconditional force-push can replace the previous tip and remove work from the factory branch. [Checkout decision](../../packages/agent-stage/src/executor.ts#L707) · [Previous ref lookup](../../packages/agent-stage/src/git.ts#L108) · [Push](../../packages/agent-stage/src/git.ts#L215)

Two recorded harness turns receive the identical attempt against a local bare Git repository and loopback proxy. Both report `submitted`. After the second turn the first turn's `first.txt` is gone. Reconcile the pushed tip against a durable per-attempt receipt and reuse the original outcome. Make any subsequent update conditional on the expected old tip. [Review test](../../packages/agent-stage/test/review/p1-r2a-recovery.test.ts#L25)

### FX-01 · high · A canceled run can open its draft PR after restart

The scheduler persists `effect.started` before calling the effector. Opening a draft PR leaves the run cancelable. After a crash, a recovered job sees the old start receipt and proceeds to its first external write even if the coordinator has since acknowledged cancellation. [Start and delivery](../../packages/workflow/src/scheduler.ts#L109) · [Applying transition](../../packages/workflow/src/decide.ts#L1401) · [Cancellation](../../packages/workflow/src/decide.ts#L1640)

The fixture records the start, interrupts before the fake forge receives a call, and cancels the run. Redelivery then calls `github.open_pull_request` once. Serialize cancellation with outward writes. Either refuse cancellation while their outcome is unknown, or reconcile a previous delivery and suppress any new write following an accepted cancellation. [Review test](../../packages/workflow/test/review/p1-r2a-effects.test.ts#L6)

### FLOW-01 · high · The built-in workflow asks GitHub to merge a draft PR

The template opens a draft, waits for review and proceeds directly to merge. The open effector creates a draft and the merge effector calls GitHub's merge endpoint. The architecture calls for a ready transition, and GitHub requires draft PRs to become ready before merge. [Template](../../packages/workflow/templates/dev.issue-to-pr.yaml#L86) · [Open as draft](../../packages/effectors/src/pulls.ts#L124) · [Merge call](../../packages/effectors/src/merge.ts#L96) · [Architecture](../../docs/architecture-plan.md#L295) · [GitHub draft PRs](https://docs.github.com/en/pull-requests/reference/pull-requests#draft-pull-requests)

The default workflow receives a satisfied gate pass and an approval. With a fixture forge that enforces the draft rule it ends `failed`. Add the existing `github.mark_ready` effect at the appropriate transition, preserve the approved-head binding through merge, and update the bundled template copy. [Review test](../../packages/workflow/test/review/p1-r2a-workflow.test.ts#L63)

### REC-01 · medium · A durably satisfied gate pass can become a gate error on restart

The gate runner commits pass facts before the scheduler separately submits `gate_pass_finished`. If the worker stops between the two commits, recovery invokes the gate runner again for the same pass ID. The later result can contradict the completion already in the event log. [Durable pass fold](../../packages/workflow/src/state.ts#L460) · [Pass dispatch](../../packages/workflow/src/scheduler.ts#L432) · [Separate finish command](../../packages/workflow/src/scheduler.ts#L459)

The fixture commits `gate.pass_completed` with `satisfied`, restarts over the same store and makes the second runner unavailable. The workflow becomes `blocked` instead of entering review. Recover settlement and feedback from the durable pass result. Give any genuinely new evaluation its own pass identity. [Review test](../../packages/workflow/test/review/p1-r2a-workflow.test.ts#L146)

### RERUN-01 · medium · An explicit rerun of all gates can reuse cached results

The operator action with no gate name means rerun the whole pass. The coordinator tells the scheduler to bypass the cache only for a named gate. Its named override also lives in a process-local map. The verifier treats an absent override as permission to use the cache. [Action handling](../../packages/workflow/src/coordinator.ts#L235) · [Scheduler map](../../packages/workflow/src/scheduler.ts#L86) · [Verifier cache](../../packages/verify/src/gate-runner.ts#L95)

An operator requests `rerun_gate` after a gate error. The next runner request carries undefined, where its contract requires `[]` for a fresh evaluation of all gates. Persist the named or all-gates selection in the new pass request and restore it during dispatch and recovery. [Review test](../../packages/workflow/test/review/p1-r2a-workflow.test.ts#L135)

### APR-04 · medium · High-risk review accepts approval without its required reason

The high-risk template declares `require.reason`. Even on a fresh open/decide cycle in the approvals package, opening the policy drops that requirement and decision validation asks for a comment only for certain closing decisions. An eligible reviewer can satisfy an approval without leaving the required rationale. [Required reason](../../packages/workflow/templates/dev.issue-to-pr.yaml#L141) · [Opened state](../../packages/approvals/src/policies.ts#L290) · [Comment check](../../packages/approvals/src/policies.ts#L399)

The fixture opens a policy with a required reason and submits an ordinary web approval with no comment. It receives `accepted: true`. Preserve the requirement in approval state and validate nonblank reasons for the applicable decisions at the authoritative decision boundary. [Review test](../../packages/approvals/test/review/p1-r2a-policy.test.ts#L37)

### RPL-01 · medium · Replay reports success when a workflow run's live projection is missing

Replay classifies every missing run row as an unprojected external writer. It then removes such runs from the rebuilt active list before comparison. Losing the stored projection for an actual workflow run can therefore produce an all-clear result. [Missing row classification](../../packages/cli/src/replay.ts#L115) · [Active comparison](../../packages/cli/src/replay.ts#L146)

The fixture completes an agent run with lease events, removes only its run projection, and leaves the event stream intact. Replay returns `ok: true`. Identify ownership from durable writer metadata or workflow-specific facts. Report a missing expected run row as a mismatch, while retaining verify-only compatibility. [Review test](../../packages/cli/test/review/p1-r2a-replay.test.ts#L6)

### REV-02 · medium · An unchanged first review page hides new reviews on later pages

One ETag for the first page guards a cache containing every review page. A 304 for page one reuses all pages indefinitely while that page stays stable. A new review on the tail of a long PR can go unnoticed. [Collection cache](../../packages/cli/src/up-reviews.ts#L74) · [304 handling](../../packages/cli/src/up-reviews.ts#L79)

The fake forge returns a stable first-page ETag and adds an approval on page two. The second poll forwards zero decisions. Validate each cached page independently and follow the pagination links through the current tail, including when an earlier page is unchanged. [Review test](../../packages/cli/test/review/p1-r2a-reviews.test.ts#L38)

### APR-02 · medium · Configured autonomy never reaches the live approval policy

The coordinator's decision code supplies the policy and actors at open but omits the configured autonomy mode, scope and classified work. The real policy sets `autoApprove` only when it receives that context. An eligible low-risk run in auto mode therefore waits for a person. [Open call](../../packages/workflow/src/decide.ts#L1140) · [Autonomy contract](../../packages/workflow/src/contract.ts#L353) · [Policy computation](../../packages/approvals/src/policies.ts#L289)

A low-risk workflow with `auto` mode, a matching tier scope, clean scripted gates and the real policy engine emits no `approval.auto_approved`. Pass the pinned autonomy settings and current work classification through the existing contract and retain the advisory checks before settlement. [Review test](../../packages/workflow/test/review/p1-r2a-workflow.test.ts#L179)

### APR-03 · medium · Escalation targets the original reviewers instead of the configured backup

The timer handler sends reminders and escalations to the current eligible roster, falling back to the owner. It never resolves `timeout.escalate_to`, and the workflow projection does not add new eligible approvers on escalation. An unavailable reviewer can leave the approval waiting until expiry. [Timer handler](../../packages/workflow/src/decide.ts#L1488) · [Escalation resolver](../../packages/approvals/src/policies.ts#L457) · [Approval fold](../../packages/workflow/src/state.ts#L492)

The fixture sets a one-hour escalation from the owner to a named backup. Advancing time emits `approval.escalated` addressed to the owner. Use the pinned policy's escalation resolver, apply the same exclusions and fold the resulting eligible reviewers into live and replayed state. [Review test](../../packages/workflow/test/review/p1-r2a-workflow.test.ts#L190)

### INT-02 · medium · Changing an issue title can leave a matching issue permanently ignored

The issue fingerprint contains state, labels and assignees. Intake uses it to skip evaluation even though the source predicate can inspect the title. Editing only the title of a previously ignored issue can make it eligible without ever starting its run. [Fingerprint](../../packages/intake/src/issues.ts#L69) · [CEL inputs](../../packages/intake/src/work.ts#L228) · [Skip unchanged](../../packages/intake/src/work.ts#L368)

The fixture polls a labeled issue titled `Draft`, observes `when_false`, changes its title to `Ready` and advances its update time. A second poll still submits nothing. Include predicate inputs in the observation fingerprint and keep the submitted-run deduplication key stable across observations. [Review test](../../packages/intake/test/review/p1-r2a-intake.test.ts#L54)

### CRON-01 · medium · A weekday step can admit daily runs

The parser computes the correct weekday set for `*/2`, then marks the field unrestricted because it starts with a star. The day matcher consequently ignores membership in that set. A schedule intended for alternate weekdays can start extra work. [Flags](../../packages/intake/src/cron.ts#L105) · [Day matching](../../packages/intake/src/cron.ts#L125)

For `0 0 * * */2` in UTC, the next tick after Sunday November 22, 2026 is reported as Monday the 23rd. The next member of the configured set is Tuesday the 24th. Use the cron wildcard flags to choose AND versus OR, and test the actual day sets in either case. [Review test](../../packages/intake/test/review/p1-r2a-intake.test.ts#L95)

### DIFF-01 · medium · Tab-containing filenames lose their line counts

The raw path is NUL-delimited and can contain a tab. Parsing its numstat record with an unrestricted tab split truncates the filename before the path lookup. The affected file can be counted as zero changed lines, distorting diff limits and risk classification. [Numstat parsing](../../packages/verify/src/git-change.ts#L118) · [Line aggregation](../../packages/verify/src/git-change.ts#L369)

A normal numstat record for `notes\t2026.txt` contains 12 additions and 3 removals. The parser reports zero for both. Consume only the first two tab separators and preserve the entire remaining path, including the existing two-path rename encoding. [Review test](../../packages/verify/test/review/p1-r2a-change.test.ts#L58)

### CRED-01 · low · The development forwarder omits a required placeholder check

The local development provider accepts an empty collection of presented keys because its validation checks only whether any value differs from the placeholder. An empty collection passes that predicate and reaches the code that attaches the run credential. A misconfigured local harness can therefore consume the run's model budget without presenting the expected placeholder. This finding is specific to the opt-in local provider. [Validation and substitution](../../packages/cli/src/up-sandboxes.ts#L93) · [Provider selection](../../packages/cli/src/up-sandboxes.ts#L165)

With an empty header map, the parser returns zero keys and the rejection predicate evaluates to false. This was checked by source inspection. Require a valid placeholder before substitution and test the empty-header case against a stub transport.

## Coverage and limits

- **Intake and replay.** The coordinator derives run identity from the issue deduplication key. Existing tests exercise duplicate submissions and recovery of a submitted observation. The new issue findings concern attribution and missed observations. Replay used the real workflow fold and a terminal stream with agent and lease events. [Run identity](../../packages/workflow/src/coordinator.ts#L121) · [Issue tests](../../packages/intake/test/issues.test.ts#L223)
- **Credentials and egress.** Reviewed the run-token lifecycle, git proxy wiring, sandbox resolver and executor cleanup against ADR-0011. Local tests cover placeholder substitution, token revocation, proxy shutdown and recorded harness output. The review used synthetic credentials. Live credential handling by GitHub or model providers, Linux egress, SSH and the two-week dogfood exercise remain unverified. [ADR-0011](../decisions/0011-sandbox-egress.md) · [Token and lane tests](../../packages/cli/test/up-agents-parts.test.ts#L74)
- **CLI and templates.** Reviewed init and validation, the compiler and simulator, and the runtime template. The documented solo-owner overlay deliberately changes the team quorum. FLOW-01 is about draft readiness on ordinary merge. The early success of queued merges is already recorded separately. [Solo policy and known queue behavior](../phase-1/plan.md#L360)
- **Boundaries.** Crash tests interrupt at named durable steps using local stores, a fake clock and recorded dependencies. AGT-01 makes real Git commits and pushes to a temporary local repository. No live agent, hosted forge or merge queue was used. Production fixes belong to the owning packages. The review adds only this report and the skipped tests.

The workflow and approvals owners need a common reconstruction of the effective policy. CLI and verify need to agree on authenticated stats failures. Agent-stage and workflow need to reconcile a push with its attempt. The lead should choose how explicit gate reruns are persisted before changing shared event contracts.

## Verification

With the 22 review tests skipped, `bun run check` passed lint, TypeScript, the web check and both test suites. Vitest on Node 24.22.3 reported 2,198 passed and 82 skipped. Bun 1.4.5 reported 2,204 passed and 81 skipped. Earlier runs under host load hit existing timeout-sensitive tests in the verify pipeline, cron and agent-stage budget suites. The successful run kept their original time limits and used one Vitest worker. The repository secret scan passed.

From the repository root in zsh, enable only this review's assertions in a clean checkout, run both test runners, then restore the skips. At the reviewed revision the two test commands each report 22 failures across nine files.

```zsh
source ~/.nvm/nvm.sh && nvm use
bun install --frozen-lockfile
(
  proofs=(packages/*/test/review/p1-r2a*.test.ts)
  trap 'perl -pi -e "s/^it\\(/it.skip(/" "${proofs[@]}"' EXIT
  perl -pi -e 's/^it\.skip\(/it(/' "${proofs[@]}"
  bun run test "${proofs[@]}"
  bun test "${proofs[@]}"
)
```

The full check used a locally built factory-net and a temporary Docker CLI wrapper so inherited fixtures ran under the required `sf-p1-r2a-` prefix. To reproduce in a fresh checkout, create the wrapper and run the standard commands below.

```zsh
source ~/.nvm/nvm.sh && nvm use
review_tools=$(mktemp -d /tmp/sf-p1-r2a-tools.XXXXXX)
export SF_REVIEW_DOCKER=$(command -v docker)
cat > "$review_tools/docker" <<'PY'
#!/usr/bin/env python3
import os
import re
import subprocess
import sys

real = os.environ["SF_REVIEW_DOCKER"]
prefix = re.compile(r"(?<![\w/.-])(sf-p[01]-)(?!r2a-)(?=[\w-])")

def scope(arg):
    if arg.startswith("name=^/"):
        return "name=^/" + scope(arg[len("name=^/"):])
    return prefix.sub(lambda match: "sf-p1-r2a-" + match[1], arg)

args = [scope(arg) for arg in sys.argv[1:]]
if args[:1] == ["ps"] and any("{{.Names}}" in arg for arg in args):
    result = subprocess.run([real, *args], stdout=subprocess.PIPE)
    sys.stdout.buffer.write(result.stdout.replace(b"sf-p1-r2a-sf-p", b"sf-p"))
    sys.exit(result.returncode)
os.execv(real, [real, *args])
PY
chmod +x "$review_tools/docker"
( cd go/factory-net && go build -p 2 -o "$review_tools/factory-net" ./cmd/factory-net )
export PATH="$review_tools:$PATH" FACTORY_NET_BIN="$review_tools/factory-net"
export VITEST_MAX_WORKERS=1
bun run check
bun run secrets:scan
```

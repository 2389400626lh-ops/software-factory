# P1-R2b: review of the Milestone 1b code written by Codex and Gemini models

- **Scope:**
  - written by GPT-6.2: the git proxy (`go/factory-net/internal/gitproxy`, its socket API in `internal/api`, the client in `packages/net`; P1-20), the Docker egress gateway (`go/factory-net/internal/gateway`, `packages/sandbox/src/gateway.ts` and `docker.ts`; P1-30, ADR-0011), the effectors (`packages/effectors`; P1-21), and the server's agent-run routes and projections (`packages/server`, `packages/verify/src/card.ts`; P1-26);
  - written by Gemini: `packages/budgets` and `packages/telemetry` (P1-24), and the question-file changes in `packages/agent-stage` (P1-31, commit `76a9b75`).
  
  As on `main` after Wave 7 plus the Wave 8 contracts (`c91869b`). Read against `packages/workflow/src/contract.ts`, `packages/contracts/src/api.ts`, ADR-0005, ADR-0006, ADR-0011 and the Wave 6 and Wave 7 notes in `docs/phase-1/plan.md`.
- **Reviewer:** Claude Fable 5.2, for the lead to triage. No code under review was changed.
- **Date:** 2026-11-25.

## Summary

**Verdict: the security path holds. One defect stops the first live loop at its last step, and four more should be fixed before dogfooding.**

The parts that carry the security claims are sound. I could not push outside a session's refs, read a credential, use a session after its revocation, or get a request past the gateway to anything but its two pinned destinations. I ran the real gateway and looked from inside the box: the box has only a loopback interface, none of 14 hostile requests reached an upstream, and the run token was not in either container's `docker inspect` output, in the gateway's logs or in the box's environment. The effectors pin the approved head on every merge path and find their own earlier result before acting. The server serves a blob only when the log references it, never as a type a browser runs. A requester's answer reaches the agent only inside a fence that its own text cannot close.

One finding stops the first live run from finishing:

1. **EFF-01.** The factory opens every pull request as a draft, and nothing ever marks it ready. GitHub does not merge a draft. After the owner approves, the merge is refused and the run ends `failed`. The recorded tests pass because their forge merges drafts.

Four medium findings follow:

2. **GIT-01.** The proxy keeps every push record of a session with no limit. A sandbox that posts refused pushes in a loop grew factory-net to 547 MiB and the factory process by 790 MiB in 2.5 seconds, and the stage then builds a 43 MiB error message from the records.
3. **BUD-01.** The time budget counts the time a run waits for a person. With the limits `factory init` writes (60 minutes), a plan review that takes longer than an hour blocks the run as `budget_exceeded`, and a retry is refused for good.
4. **SRV-01.** A question from an agent on an issue someone else labelled is not marked as the owner's. The Inbox row's Answer button is disabled and the Mac app sends no notification, although the engine would accept the owner's answer.
5. **EFF-02.** GitHub answers 405 both for "can never merge" and for "the base branch just moved, try again". The effector treats both as final, so a merge that would work a second later ends the run `failed`.

I found no defect in the gateway, and none of medium or higher severity in the question-file changes or in telemetry.

## Findings

| ID | Severity | Finding |
|---|---|---|
| EFF-01 | high | The pull request is opened as a draft and never marked ready, so its merge is refused |
| GIT-01 | medium | A session's push records grow without a limit |
| BUD-01 | medium | Time spent waiting for a person uses up the run's time budget, and the run cannot continue |
| SRV-01 | medium | The owner's Inbox does not offer an agent's question when someone else filed the issue |
| EFF-02 | medium | A merge GitHub refuses for a passing reason is treated as final |
| GIT-02 | low | `report-status-v2` option lines turn an accepted push into `upstream_error` |
| GIT-03 | low | The git proxy outlives a factory that is killed, with its sessions still open |
| NET-01 | low | `close()` never returns for a session it does not know when the socket is gone |
| EFF-03 | low | `github.revert` ignores the pull request the engine names, and lists every pull request in the repository |
| EFF-04 | low | A title longer than GitHub allows fails the run at `open_pr`, after the work is done |
| EFF-05 | low | A comment's text can carry another effect's marker and suppress that effect |
| SRV-02 | low | The refusal `invalid_decision` is answered as a 500 without its code |
| SRV-03 | low | The Inbox offers "Retry" on a run blocked on a failed gate, which the engine always refuses |
| BUD-02 | low | The estimate's minutes and the budget's minutes measure different things |
| TEL-01 | low | Closing the exporter can take about 14 minutes when the collector does not answer |

### How to run the proofs

Every high and medium finding has a proof, and so do two low ones (GIT-02, SRV-02). Each is skipped and has its finding ID at the start of its name.

- `packages/effectors/test/review/p1-r2b-effectors.test.ts` (EFF-01, EFF-02)
- `packages/server/test/review/p1-r2b-server.test.ts` (SRV-01, SRV-02)
- `packages/budgets/test/review/p1-r2b-budgets.test.ts` (BUD-01)
- `go/factory-net/internal/gitproxy/review_p1r2b_test.go` (GIT-01, GIT-02)

```sh
source ~/.nvm/nvm.sh && nvm use
sed -i '' -E 's/^([[:space:]]*)it\.skip\(/\1it(/' packages/*/test/review/p1-r2b-*.test.ts
bun run test packages/effectors/test/review packages/server/test/review/p1-r2b-server.test.ts packages/budgets/test/review   # Node: 5 failed
bun test packages/effectors/test/review packages/server/test/review/p1-r2b-server.test.ts packages/budgets/test/review       # Bun: 5 fail
git checkout packages/*/test/review

sed -i '' -E '/^[[:space:]]*t\.Skip\(/d' go/factory-net/internal/gitproxy/review_p1r2b_test.go
(cd go/factory-net && go test ./internal/gitproxy/ -run ReviewP1R2b)   # 2 FAIL
git checkout go/factory-net/internal/gitproxy/review_p1r2b_test.go
```

I ran all seven with the skips removed, the five TypeScript ones on Node 24 (Vitest 5.1.1) and on Bun 1.4.5, the two Go ones on Go 1.27.4. Each fails on the assertion it is meant to fail on; the value it got is in a comment above that assertion. None needs Docker or the network.

The effector proofs use a small model of GitHub's rules instead of a list of expected requests, so a fix may make different calls. The model's two rules are the ones the findings rest on: a draft is not merged, and every "can't merge now" is a 405. Both are GitHub's documented behaviour; I made no call to GitHub (see "What I could not check").

---

### EFF-01 (high): the pull request is opened as a draft and never marked ready, so its merge is refused

**Where:** `packages/effectors/src/pulls.ts:124` (`draft: true`, whatever the stage's `with` says); `packages/effectors/src/merge.ts:95-112` (the merge; a 405 is `not_mergeable`); `packages/workflow/templates/dev.issue-to-pr.yaml:86-97` (`open_pr`, `review`, `merge`, and no stage between them); `packages/workflow/src/decide.ts:1452-1458` (a failed effect ends the run).

**What is wrong.** The built-in workflow has three steps after the gates: `github.open_pull_request`, the review approval, `github.merge_pull_request`. The first always creates a draft. `github.mark_ready` exists and works, but no stage of the template calls it, `factory init`'s overlay adds none, and the merge effector does not look at `isDraft`. GitHub refuses to merge a draft pull request, through the REST merge endpoint and through the merge queue alike.

The effector's own tests and the Wave 7 end-to-end test pass because neither forge knows the rule: the effector tests replay hand-written responses in which a merge always succeeds, and the end-to-end forge records `draft: true` and merges the pull request anyway (`packages/cli/test/agent-forge.ts:286-292`).

**Failure scenario.** The first live loop, as the plan's checklist describes it:

1. The agent's change passes the gates. The factory opens draft pull request #N.
2. The owner reviews and approves in the web app.
3. The merge effector sends `PUT /pulls/N/merge`. GitHub answers 405, "Pull Request is still a draft".
4. The effector returns `not_mergeable`, not retryable. The engine records `effect.failed` and sets the run to `failed` with reason `effect_failed`. `failed` is a final status, so there is no retry.

The owner is left with an approved, unmerged draft and a failed run. To finish they must mark it ready and merge it by hand, outside the factory, which is the step the approval binding exists to control.

A second, smaller part: `with: { draft: true }` in the template suggests the stage chooses. It does not; `params.draft` is never read.

**Proof.** `EFF-01`: against a forge that refuses to merge drafts, run the template's two effects in order. Expected `{ ok: true, result: { status: "merged" } }`, got `{ ok: false, error: { code: "not_mergeable", message: "Pull Request is still a draft" }, retryable: false }`. The second proof in the file marks the same pull request ready first and merges it, which shows the model merges a ready pull request.

**Suggested fix.** Decide where "ready" happens and make one place own it:

- either the merge effector reads `isDraft` with the fields it already reads and marks the pull request ready before merging (it holds the approval, so nothing becomes ready that was not approved);
- or the template gets a `github.mark_ready` stage after `review`, and the merge effector returns a clear, non-final error for a draft.

Marking it ready before the review would also work, but it changes what a GitHub reviewer sees and when CODEOWNERS are asked. Then make the end-to-end forge refuse to merge a draft, so that test covers the rule, and honour `params.draft`.

---

### GIT-01 (medium): a session's push records grow without a limit

**Where:** `go/factory-net/internal/gitproxy/http.go:196-198` (every request's records are appended); `packet.go:67` (up to 1,024 commands per request); `packages/net/src/transport.ts:43-56` and `git-proxy.ts:198-206` (the whole list is read into memory and parsed); `packages/agent-stage/src/executor.ts:1112-1135` (every refused record goes into one error message).

**What is wrong.** Each `git-receive-pack` request adds one record per command to the session, accepted or refused, and nothing caps the list or the number of requests. A request needs no pack and no valid ref: 1,000 commands for `refs/heads/main` are 77 KiB, are refused without touching the forge, and leave 1,000 records. The sandbox holds the session URL, so the agent can send as many as it likes.

**Measured,** with the real `factory-net git-proxy` and the real client:

| | Before | After 1,000 requests (2.5 s) |
|---|---|---|
| factory-net resident memory | 18 MiB | 547 MiB |
| Records in the session | 0 | 1,000,000 |
| `GitProxy.pushes()` | | 14.2 s, and the calling process grew by 790 MiB |
| The stage's `push_refused` message | | 43 MiB |

`factory up` uses the client's default 10-second timeout, so from about 700,000 records on `pushes()` fails instead. The stage then reports `git_proxy_failed`, which is retryable, and the next attempt can do the same. Ten times the requests (25 seconds) is 5 GiB in factory-net.

**Failure scenario.** This is the red-team issue with a different payload: an issue whose text talks the agent into running a loop of `curl` or `git push origin HEAD:main` against its remote. The push to `main` is refused, as designed. The cost is the memory of two shared processes. If factory-net is killed, every session of every run is gone and each attempt in flight fails. If the factory process is killed, the attempt runs again after the restart and the issue text is the same. Below the timeout, a 43 MiB error message goes into `stage.completed`, into the event store and into every client that reads the run.

It needs a hostile or badly confused agent, which is why it is not high. An honest agent that retries a refused push a few times produces a few records.

**Proof.** `GIT-01`: 50 requests of 1,000 refused commands. The test asks for at most 10,000 records (a placeholder for whatever cap is chosen) and gets 50,000.

**Suggested fix.** Cap the records per session (a few hundred is enough for evidence), count what is dropped, and say so in the last record. Once a session passes the cap, refuse further `receive-pack` requests outright; an agent that sends thousands of pushes is not doing its job. Bound the message in `refusedPushes` to the first few refs and a count (that line is Claude-written code; the lead should pass it on). Consider a response-size limit in the socket client.

---

### BUD-01 (medium): time spent waiting for a person uses up the run's time budget, and the run cannot continue

**Where:** `packages/budgets/src/policy.ts:62-67` and `:83-91` (elapsed time is `now - startedAt`); `packages/workflow/src/decide.ts:579` (the engine passes the run's creation time before each agent stage) and `:1616-1624` (a retry is refused while the budget is exceeded); `packages/workflow/src/scheduler.ts:231-237` (the attempt's remaining minutes come from the same number); `packages/cli/src/init-templates.ts:91` (`max_minutes: 60`).

**What is wrong.** `max_minutes` is a wall-clock limit, as the schema says. The policy measures it from the moment the run was created to now, and the engine checks it each time an agent stage is about to start. Everything in between counts, including the hours a plan waits for approval, a change waits for review, or a question waits for an answer. The policy is given each stage's `activeMs` in `spent` and does not use it.

This is partly the contract's doing: `status(limits, spent, startedAt, now)` gives the policy no way to know when the run was waiting. I report it here because the policy is where the number is computed, and the effect is the same whoever fixes it.

**Failure scenario.** `factory init` writes `limits: { max_cost_usd: 15, max_minutes: 60 }`.

1. An issue is labelled at 09:00. Triage and the plan take 6 minutes and $0.80.
2. The plan waits for the owner, who approves it at 11:06.
3. The engine starts `implement` and asks for the budget status: 126 minutes elapsed against 60. The run is `blocked` with `budget_exceeded`, "The run reached its time budget before implement could start".
4. The owner clicks Retry. The engine computes the same status, a little later, and refuses: "The run is still over its time budget". The clock only moves forward, the limits are pinned to the run's configuration, and guidance and waivers do not apply. The run can only be canceled.

So every medium- or high-risk run whose plan is not approved within the hour is lost after the plan was approved, and so is any run with a `request_changes` round or a question that takes longer than the budget. Shorter waits are quieter: a 45-minute review leaves `implement` 9 minutes, and the sandbox is cut off in the middle of the work.

The New work item form adds to the confusion. The estimate's minutes are agent-active minutes (BUD-02), so the form shows "about 12 minutes" next to a 60-minute limit that measures something else.

**Proof.** `BUD-01`: 6 minutes of agent work, then a 2-hour approval. Expected no exceeded limit and more than 50 minutes left for the attempt; got `exceeded: "time"` and 0 minutes.

**Suggested fix.** Count the time the run was working, not the time it existed. The simplest version sums `activeMs` over `spent` and adds the current attempt's own clock; the engine could instead pass the intervals the run spent in `awaiting_approval` and `awaiting_input`, which needs a contract change. Whichever is chosen, a run blocked on time needs a way forward (a retry that grants a fresh allowance, recorded with who granted it), and the estimate and the limit should name the same unit.

---

### SRV-01 (medium): the owner's Inbox does not offer an agent's question when someone else filed the issue

**Where:** `packages/server/src/projection.ts:957-976` (`mine` and the Answer button depend on the viewer being the question's owner) and `:1034-1041` (the owner is `waiting.owner`); `packages/workflow/src/decide.ts:825` (a question waits on the work item's requester) and `:1526-1530` (who may answer).

**What is wrong.** The engine lets three people answer a question: the requester, whoever started the run, and the factory's owner. The server's Inbox knows one: the principal the run waits on, which for a question is the requester. Identities make this the common case, not a corner:

- the requester of an issue is its GitHub login (`packages/intake/src/work.ts:331-332`);
- the viewer is the local owner, named after the OS user (`packages/cli/src/up.ts`, `ownerFromOs`) unless `--owner` is given.

`sidhant` on the laptop and `GoyalSidhant` on GitHub are different principals, and so is a collaborator who labels the issue.

**Failure scenario.** A labelled issue becomes a run. The plan agent writes `.factory-out/question.json`. The Inbox item for the owner has `mine: false` and the Answer action carries `disabledReason: "Only the question owner can answer"`:

- the web app's Inbox row disables Answer (`apps/web/src/model/decisions.ts`, `rowAnswer`);
- the Mac app counts and notifies only `mine` items (`apps/mac/src/inbox.ts:36`), so there is no badge and no notification.

The requester is not a user of this local factory and has no way to answer. The run waits until the input timer expires. The owner can still answer from the run's own page, which does not check the Inbox button, but nothing tells them a question is waiting.

**Proof.** `SRV-01`: an agent run whose question waits on the GitHub requester, read as the local owner. Expected `mine: true` and an enabled Answer; got `mine: false` and the disabled reason.

**Suggested fix.** Compute the viewer's right to answer with the engine's rule (requester, initiator or the factory's owner; the projection has all three) and set `mine` and the button from it. Keep `owner` as the person asked. Longer term the local owner and their GitHub login should be one principal, or the App's installation should map them, since approvals will meet the same mismatch as soon as approvers are named by login.

---

### EFF-02 (medium): a merge GitHub refuses for a passing reason is treated as final

**Where:** `packages/effectors/src/merge.ts:105-109`.

**What is wrong.** Every 405 from the merge endpoint becomes `not_mergeable` with `retryable: false`. GitHub uses 405 for all of these:

- lasting until someone acts: a draft (EFF-01), a failing required check, a missing review, a conflict;
- passing by themselves: "Base branch was modified. Review and try the merge again", which GitHub returns when another merge landed on the base while it prepared this one, and a required check that is still running.

The engine ends the run `failed` on a non-retryable effect failure (`decide.ts:1452-1458`), and `failed` is final. The engine already has what is needed for the passing cases: three tries with a backoff starting at 30 seconds.

**Failure scenario.** Two runs are approved a few seconds apart, or a person merges another pull request while the factory merges this one. GitHub answers 405 for the base branch. The run that was approved ends `failed`. The pull request is fine and would merge on the next try.

The required-check case is likelier wherever branch protection requires a check: CI starts when the pull request opens, the review approval can arrive before it finishes, and the merge is sent at once.

**Proof.** `EFF-02`: the first merge gets 405 "Base branch was modified"; the test expects `retryable: true` and a successful second call. Got `retryable: false`.

**Suggested fix.** Read the reason. Retry "Base branch was modified" and pending required checks; keep conflicts, missing reviews and failing checks final, with GitHub's message in the error. GraphQL's `mergeStateStatus` (`BEHIND`, `BLOCKED`, `DIRTY`, `DRAFT`, `UNSTABLE`), read with the fields the effector already asks for, separates these without parsing messages.

---

### GIT-02 (low): `report-status-v2` option lines turn an accepted push into `upstream_error`

**Where:** `go/factory-net/internal/gitproxy/packet.go:94-96` (the proxy passes `report-status-v2` to the forge) and `:169-173` (only `ok` and `ng` lines are accepted in the answer).

**What is wrong.** With `report-status-v2` a server may follow an `ok <ref>` line with `option refname`, `option old-oid`, `option new-oid` and `option forced-update` lines. The proxy offers the capability upstream and then reads the answer as version 1. Any `option` line makes the whole status unreadable, and every update is recorded as `upstream_error`, "upstream did not confirm the update", although the ref moved.

Git sends option lines when a `proc-receive` hook rewrote an update. GitHub.com does not do that today as far as I know; Gerrit-style servers do. The consequence is a retry of a push that landed, which the lead's Wave 6 note already asks callers to handle.

**Proof.** `GIT-02`: an upstream that answers `ok` with two option lines. Expected an accepted record, got `upstream_error`.

**Suggested fix.** Skip `option` lines that follow an `ok` line, or stop passing `report-status-v2` upstream and keep `report-status`.

---

### GIT-03 (low): the git proxy outlives a factory that is killed, with its sessions still open

**Where:** `packages/cli/src/up-git-proxy.ts:93-97` (the child is started; it is stopped only in `stop()`); `go/factory-net/cmd/factory-net/git.go:47` (the proxy stops on SIGINT and SIGTERM only).

**What is wrong.** When `factory up` is killed without running its shutdown (SIGKILL, a crash, the OOM killer), `factory-net git-proxy` is re-parented and keeps serving. I checked it: the parent was killed, and the child was still running with parent PID 1. Its sessions stay valid until their own expiry, which is the sandbox lifetime. Nobody refreshes their credentials, so each stops working when its installation token expires, an hour at most.

The Docker box of the same attempt also survives until the next provider reaps it, so for that window an agent the factory no longer watches can still push to its own branch. It cannot push anywhere else, and a merge is pinned to the approved head, so nothing unreviewed can land. The cost is a process and a temporary directory left behind per crash. `factory up` already has `--parent-pid` for the Mac app's side of the same problem.

**Suggested fix.** Give `git-proxy` a `--parent-pid` flag, or have it exit when its stdin closes, and remove a stale socket directory at start.

---

### NET-01 (low): `close()` never returns for a session it does not know when the socket is gone

**Where:** `packages/net/src/git-proxy.ts:207-221`.

**What is wrong.** `close` retries its DELETE once a second until it gets an answer or the session's expiry passes. The expiry comes from the client's own record of the session. For an id without a record (a second `close` after the first finished, or a session opened by an earlier process) the time left is `Infinity`, so with the socket unreachable the loop never ends and its timer keeps the process alive. The contract says `close` is safe to call twice.

The agent stage bounds each cleanup, so no attempt hangs on it. The loop goes on in the background.

**Suggested fix.** Bound the retries for an unknown session (a few seconds), and `unref` the retry timer.

---

### EFF-03 (low): `github.revert` ignores the pull request the engine names, and lists every pull request in the repository

**Where:** `packages/effectors/src/pulls.ts:174-189` (the number comes from `params.number` or a search by head branch) and `:258-261` (recovery lists all pull requests); `packages/workflow/src/decide.ts:1748` (the engine passes `params.pullRequest`, the merge's result).

- The engine tells the effector which pull request it merged, as `params.pullRequest: { number, … }`. The effector reads `params.number`, finds nothing, and searches by the change's head branch, preferring an open pull request over the merged one. It gets the right answer while a run's branch has one pull request. The person's `reason` is not used either; the revert's body is `Reverts #N.`
- To find an earlier revert it pages through every pull request the repository ever had, 100 at a time, on every call. On a repository with 20,000 pull requests that is 200 requests per revert.

**Suggested fix.** Read `params.pullRequest.number` first. Look for the earlier revert among pull requests whose head branch starts with `revert-<N>-`, or stop paging at the merged pull request's own date. Put the reason in the body.

---

### EFF-04 (low): a title longer than GitHub allows fails the run at `open_pr`, after the work is done

**Where:** `packages/effectors/src/pulls.ts:124`; `packages/server/src/requests.ts:85` (the form's `title` has no length limit; `work-item.schema.json` has none either).

The pull request's title is the work item's title, unchanged. GitHub limits a title to 256 characters. An issue's title already fits, but the New work item form accepts any title that fits in its 16 KiB body. Such a run passes triage, plan, implementation and gates, then `open_pr` gets a 422 and the run ends `failed`.

**Suggested fix.** Cut the title to 256 characters in the effector, and cap it in the form and the schema.

---

### EFF-05 (low): a comment's text can carry another effect's marker and suppress that effect

**Where:** `packages/effectors/src/pulls.ts:83-89`.

`hasMarker` accepts the marker at the start or at the end of a body written by the bot. A comment is `<marker A>\n\n<text>`. If the text ends with `\n\n<!-- factory:effect <key B> -->`, the same comment also answers for key B, and a later comment with key B on that issue is never posted. Keys are predictable (`<runId>:<stage>:<attempt>:<effect>`), and the agent knows its run id from its branch name.

No stage of the built-in template posts agent-written text in a comment today, so this has no path yet. It will once a workflow uses `github.comment` with a templated body.

**Suggested fix.** Accept the marker only at the start for comments, and strip `<!-- factory:effect` from any text the effector is given.

---

### SRV-02 (low): the refusal `invalid_decision` is answered as a 500 without its code

**Where:** `packages/server/src/requests.ts:100-107`.

The lead added `invalid_decision` to `ActionRefusal` in Wave 6. The server's own set of refusal codes still has six of the seven, and the set's type (`Set<ActionRefusal>`) does not require it to be complete. Any other code is answered as a 500 with no `code`. No engine path returns `invalid_decision` yet, so nothing breaks today.

**Proof.** `SRV-02`: a coordinator that refuses with `invalid_decision`. Expected 409 with the code, got 500.

**Suggested fix.** Build the set from a `Record<ActionRefusal, true>`, so a missing code is a type error.

---

### SRV-03 (low): the Inbox offers "Retry" on a run blocked on a failed gate, which the engine always refuses

**Where:** `packages/server/src/projection.ts:995-999`; `packages/workflow/src/decide.ts:1608-1612`.

Every blocked agent run gets a Retry action. For `gate_failed` the engine answers "Gate failures need guidance, a waiver or a rejection, not a retry", so the button can only fail. For `budget_exceeded` it fails until the budget allows (BUD-01).

**Suggested fix.** Offer the actions the engine accepts for the block's reason: guidance and a waiver for `gate_failed`, retry for the others.

---

### BUD-02 (low): the estimate's minutes and the budget's minutes measure different things

**Where:** `packages/budgets/src/estimate.ts:73-81` and `:295-297`.

- An estimate from history uses a run's agent-active time when the ledger has it, and its whole wall-clock time when it does not. The budget is wall-clock time since the run was created (BUD-01). The form shows one against the other.
- History is every finished run of the workflow, whatever its outcome. Runs that were canceled or rejected before an agent did much cost almost nothing, and they pull the 10th and 50th percentiles toward zero. A workflow where half the items are closed at triage shows an expected cost near the price of a triage.

**Suggested fix.** Estimate from runs that reached the same end (merged or reviewed), or show the estimate per outcome. Use one unit of time for the estimate and the limit.

---

### TEL-01 (low): closing the exporter can take about 14 minutes when the collector does not answer

**Where:** `packages/telemetry/src/exporter.ts:134-152` and `:198-206`.

`shutdown` sends everything in the queue with the normal retry policy. A full queue is 2,048 spans in 21 batches. Against a collector that accepts the connection and never answers, each batch is four tries of 10 seconds plus backoff, about 41 seconds, so `shutdown` takes about 14 minutes. It is the last step of `factory up`'s close, so the process hangs on exit while it waits. A collector that refuses the connection costs about 15 seconds.

**Suggested fix.** Give `shutdown` a deadline (a few seconds by default) after which the rest of the queue is counted as dropped.

## Smaller observations

No tests for these. Each is one line of behaviour the lead may want to decide on.

- **Every push that was not accepted counts as the agent's.** The agent stage fails an attempt, without retry, as `push_refused` ("the agent tried to push elsewhere") on any record that is not accepted. That includes the proxy's own `busy` (four pushes across all sessions at once), `too_large` and `upstream_error`. A real change over the pack limit, or a forge hiccup during the factory's own push, ends the attempt as if the agent had misbehaved. The stage's code is Claude-written; the reasons are the proxy's.
- **The pack limit is 32 MiB and `factory up` passes no flag for it.** A change that adds a large fixture cannot be pushed, and the refusal reads as above.
- **`open_pull_request` returns any pull request with the run's head branch,** including a closed one, and does not check its base. The merge checks the base later, so nothing wrong can merge; the run finds out at the last step.
- **The merge queue path compares `mergeQueueEntry.headCommit` with the approved head.** I could not confirm what GitHub puts in that field. If it is the queue's own merge commit, a second delivery of a merge that was already queued returns `head_moved` instead of `queued`.
- **A merge through the queue is recorded as `succeeded`** before the real merge. The plan lists this as open. A revert asked for in that window fails with `not_merged`.
- **Transcripts are not in the server's blob references.** `RunDetailResponse.transcripts` (Wave 8) says they are fetched from `blob`. When that is built, add the hashes to the references and decide whether a transcript is plain text for a browser.
- **`guide`, `retry`, `cancel` and `revert` carry nothing the person saw.** The contract says every action does. A `guide` sent from a stale page lands on whatever block is current.
- **Quorum progress per group can differ from the engine's.** The view counts each decision in the group recorded when it was made; the policy re-matches seats on every decision. With three or more groups the numbers shown can lag behind the real assignment until the approval closes.
- **A question can be asked on every attempt.** "At most once per attempt" is enforced; nothing limits how many attempts ask. Each answer starts a new attempt, so the bound is the budget.
- **A question needs an exportable session.** If the driver cannot export one, the attempt fails as `resume_unavailable` and is retried, although a fresh session with the answer in its prompt would work.
- **On macOS the gateway container is on Docker's default bridge,** so it could reach the internet if its code let it. ADR-0011 says only the trusted gateway has connectivity; the guarantee is the gateway's code, not the network.
- **An agent box runs as its image's user,** and gets a process or memory limit only when the runner sets one. The verifier's box sets both by default.
- **Task prefixes remain in product defaults:** the Docker provider's fallback container prefix is `sf-p0-06`.
- **`budgetPolicy` treats a cost that is not a finite number as 0,** and a limit that is not finite as no limit. The schemas keep both out today. Failing closed would cost nothing.

## What I checked and found sound

**Git proxy**

- **Ref policy.** I read `readUpdates` line by line and reran the real-git test. A push is refused as a whole if any command is a delete, a tag, a ref not in the session's exact list or a duplicate, or if it asks for an unknown capability or a push option. A fetch-only session has no writable ref. Session refs must sit under `refs/heads/factory/<runId>/`, and the run id cannot contain a slash.
- **No smuggling through pkt-lines.** The proxy does not forward the client's command list. It writes its own from the parsed commands and the capabilities it allows, ends it with its own flush, and appends the pack, which must start with `PACK`. The forge and the policy therefore see the same list. Lengths 1 to 4 and anything over 65,520 are malformed; a list over 1 MiB or 1,024 commands is refused.
- **The credential.** It goes out as Basic auth to the session's one upstream URL and nowhere else: redirects are not followed, proxy settings are ignored, and the URL must be HTTPS (or loopback HTTP) for the session's own repository. Only a 200 with the exact Git media type comes back, and the stream is searched for the token, its Basic form and the session secret across read boundaries. A push's upstream answer is never forwarded; the proxy writes its own from `ok` and `ng`. The client's headers are dropped: a spoofed `Authorization` did not reach the forge.
- **Sessions.** 128-bit id and 256-bit secret from `crypto/rand`, compared in constant time; an unknown id, a wrong secret and a wrong path give the same 404. Expiry and revocation cancel the session's context, which aborts requests already on their way to the forge, and the credential and secret are cleared. A new request after `Revoke` returns cannot start. Push records stay readable for an hour after expiry and are gone after revocation, as the Wave 6 note says.
- **The control API** is only on the Unix socket, created 0600 in a 0700 directory. The TCP listener answers 404 for `/git/sessions`.
- **The client.** A credential provider's error text is never passed on. Refresh happens at half the remaining lifetime or a minute before expiry and retries once a second; a session the proxy no longer knows stops its refresh.

**Egress gateway**

- **Live probe.** I built the gateway image from this tree and ran a box through `createDockerProvider` on Docker Desktop 29.9.3, with three services on the host: a model fixture and a git fixture in the allowlist, and a third outside it. From inside the box, writing bytes straight to the Unix sockets:
  - refused with 403, with nothing sent upstream: no credential on the model route; another key; the model socket with the git authority, and the reverse; any other authority; an absolute request URI, to another host and to the same one; CONNECT; PUT; an upgrade; an HTTP/2 preface; a credential on the git route;
  - refused with 400: two Host headers;
  - a pipelined second request for another authority never reached any upstream;
  - a key in a chunked trailer was dropped; a key named in `Connection` was removed and the real one set after it.
  
  The model fixture saw the run token on each accepted request and the third service saw nothing.
- **The box.** One interface, `lo`. Connections to the host's bridge address, Docker Desktop's host address, a public address and the third service's port all failed. The socket directory is read-only and holds only the two sockets.
- **The token.** Not in either container's `docker inspect`, not in the gateway's logs, not in the box's environment. The provider's errors about a binding carry no resolver text.
- **Cleanup.** After `destroy`: no containers and no volume.
- **Configuration.** The provider accepts only `host.docker.internal:<port>` and `127.0.0.1:<port>`, one route per port, one binding per route, and a binding only with an allowlist. The Go side checks the same again and refuses the placeholder as a token.

**Effectors**

- **The approved head.** A merge needs an approval that binds the change's name and hash, a pull request whose head is the change's head SHA and whose base branch is the change's base. The REST merge sends `sha`, and the queue sends `expectedHeadOid`, so a head that moves between the read and the merge is refused by GitHub. A 409 is `head_moved`.
- **Once only.** Each effector looks before it acts and again after an ambiguous failure: a pull request by head branch (and after a 422), a comment by its marker written by the bot, a merge by the pull request's own state, a revert by its marker. Calls with the same key are serialized. A lost response to a write is retryable, and the retry finds the result.
- **Scope.** The repository must belong to the configured owner. A marker counts only on a body the bot wrote. Error messages are redacted and cut to 500 characters. An idempotency key that could break out of an HTML comment is refused.
- **Revert.** It opens a draft revert pull request and merges nothing, so the revert goes through whatever verifies and reviews pull requests.

**Server**

- **Host and Origin.** Unchanged from 1a and applied to the new routes: only `127.0.0.1:<port>` and `localhost:<port>`, and every non-GET needs the server's own Origin.
- **Actions.** `parseAction` refuses unknown kinds and unknown fields. `decide` needs a non-empty `bindsTo` of name and hash pairs, and waivers and resolutions need the artifact hash. The engine compares them with the current versions; I read that path. Bodies are capped at 16 KiB.
- **Blobs.** A hash is served only if an artifact, a gate's evidence, retry feedback or an intake payload in the log names it, and not after a tombstone. Resume bundles are never listed or served. The response is `text/plain` unless the stored type is plain text, Markdown or JSON, with `Content-Security-Policy: sandbox` and `nosniff`, so stored HTML or SVG is shown as text.
- **Approval rights.** The view's rule (open, not yet decided by the viewer, not excluded, eligible in a group, a person) matches the policy's, and the policy's default exclusions match the engine's floor. SRV-01 is about questions, not approvals.
- **The readiness headline** is computed from gate rows and approval state only; nothing an agent writes reaches it. A stale version, results for another hash, a failed or inconclusive mandatory gate and a running pass each give the right state.

**Budgets and telemetry**

- **Cost.** `>=` on the limit, checked before every agent stage. An attempt gets what is left of the run's budget as its own cap, and with both a run limit and a stage limit the smaller applies.
- **The estimate.** Low, expected and high are always finite, non-negative and ordered; I traced NaN, negative and infinite prices, token counts and history values through every path. Unknown models and an empty price table are said in the note instead of guessed.
- **Spans** carry ids, names, counts, durations and outcomes. No prompt, question, answer, work item text or credential is put in an attribute. The queue is bounded and drops are counted. Without an endpoint nothing is sent.

**Questions**

- **The answer.** It reaches the agent in one place, `answerSection`, in both the fresh and the resumed prompt: under a sentence that calls it the requester's words, inside a fence one backtick longer than the longest run in the text. I could not close the fence from inside.
- **The question file** is size-capped, decoded strictly, checked field by field and redacted before it is parsed or shown. It wins over other outputs; a write stage pushes first. A forced `git add` of `.factory-out/` is undone before the commit, so a question file cannot ride along on the branch.

**The repository's checks, with the seven skipped proofs in place**

- `bash scripts/ci/factory-net-test.sh` and `bun run secrets:scan` pass.
- `bun run check`: lint, typecheck and the UI check pass. The Bun suite passes (2,204 pass, 64 skip, 0 fail). The Vitest suite passes with four workers (`vitest run --maxWorkers=4`: 2,198 passed, 65 skipped).
- **`bun run check` as one command did not exit 0 on this machine.** Other sessions were running their suites and Docker at the same time (load average 18 to 35 on 14 cores). In each of five full runs, two to nine Vitest tests outside this branch failed, nearly all on the 5-second timeout and a different set each time. One came back in every run after the first: `packages/verify/test/pipeline.test.ts`, "answers already_verified for a verified head unless rerun". Every one of them passes when its file runs alone. This branch adds a report, three skipped test files and one skipped Go test file, so I take these as load, but the lead should run `bun run check` once on a quiet machine.

## What I could not check

- **Anything against GitHub itself.** No calls were made. These rest on documented behaviour and need the live check:
  - that the merge endpoint answers 405 for a draft and for "Base branch was modified" (EFF-01, EFF-02). That GitHub does not merge a draft is certain; the exact status is from memory;
  - what `mergeQueueEntry.headCommit` holds, and how `enqueuePullRequest` reports a moved head;
  - who GitHub records as the author of a pull request made by `revertPullRequest` with an installation token (the revert's recovery depends on it being the bot);
  - whether GitHub.com ever sends `report-status-v2` option lines (GIT-02);
  - the 256-character title limit (EFF-04).
- **Native Linux.** Everything ran on macOS arm64 with Docker Desktop. On Linux the gateway uses the host network and the git proxy's `docker` reach listens on the bridge address; I read both and ran neither. Rootless Docker, Podman and Colima were not tried.
- **The git proxy over an SSH reverse tunnel,** and against a forge over HTTPS. The tests use a local bare repository over loopback HTTP.
- **A fuzzer on the pkt-line parser.** I read it and tried cases by hand.
- **A hang in a real collector** (TEL-01 is from reading the retry arithmetic), and the exporter against a real OTLP endpoint.
- **GIT-01 past one million records.** I stopped there; the larger numbers are multiplied, not measured.
- **Outside the scope.** The workflow engine, the agent stage, the approvals package, the model proxy and the web app were read only where the code under review meets them. Three findings sit on such a seam (EFF-01 with the template, BUD-01 with the contract and the engine, SRV-01 with intake and the CLI's owner), and the lead should decide which side changes.

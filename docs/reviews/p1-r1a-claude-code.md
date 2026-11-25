# P1-R1a review of Milestone 1a

Reviewed the Claude-written gate engine, static gates, judge, ledger, GitHub App setup, coordinator, verify pipeline, CLI, composite Action, web data client and SQLite driver injection at `0b67cc3`. The gate, verify, API v0 and Wave 2 event contracts were the reference points. GPT-6.2 Astra, 2026-11-24.

## Summary

The YAML gate plan and judge rubric come from the base commit. The engine finishes the current tier, stops later tiers after a mandatory failure, retries evaluator errors once, and keeps the same PR identity on a laptop and in an Action. Those properties hold in the ordinary flow.

**Hold the live check.** Three things need attention first.

1. A gate command can still read factory-owned controls from the head checkout. A cached policy can also outlive the PR metadata it evaluated. Pin both the executable controls and the inputs used to declare a pass current.
2. The store can say a head is verified while the board still says `verifying` and the forge check remains `in_progress`. Returning to an earlier head can leave the board displaying a different head's successful status. Make settlement, publication and current-head selection recoverable.
3. The supplied dogfood image builds and runs Bun and Node, but lacks Git, which this repository's gate tests require. Also fix conversion-error redaction before using a real App registration code.

The checked-in review tests are skipped. Each of the 20 tests failed at its intended assertion on Node 24.22.3 and Bun 1.4.5 when enabled.

## Findings

| ID | Severity | Finding |
|---|---|---|
| VER-06 | high | Commands can read factory-owned controls from the head checkout |
| GATE-01 | high | A policy result survives a change to the PR metadata it evaluated |
| VER-01 | high | A completed pass suppresses recovery of the lifecycle and forge check |
| VER-03 | high | Returning to an earlier head can leave a different head's success on the board |
| ACT-01 | high | The supplied runner image lacks Git for the dogfood test gate |
| APP-01 | medium | A forge error echoing a manifest code puts the code in a printable error |
| SRV-01 | medium | The static server's path check accepts a symlink outside the web root |
| CARD-01 | medium | The check run and API give the same failed pass different evidence hashes |
| CARD-02 | medium | An inconclusive advisory judge produces a blocking forge conclusion |
| CLI-01 | medium | The token selected by `up --verify` cannot publish check runs |
| VER-02 | medium | An interruption after the first durable fact can prevent every retry |
| VER-04 | medium | Two observers reporting the same merge conflict on a production receipt |
| VER-05 | medium | A reopened PR cannot verify a new head in its existing store |
| VER-07 | medium | Concurrent verification calls race on the same receipt and pass ID |
| EVD-01 | medium | A truncated evidence file is acknowledged under the full content hash |
| JDG-01 | medium | A configured judge cannot evaluate `pass_when` through either CLI entry point |
| LED-01 | medium | Import accepts an entry ID belonging to a different run |
| LED-02 | medium | A merge at an unseen SHA can count as accepted untouched |
| WEB-01 | medium | The first SSE subscription discards the snapshot cursor and replays history |
| SRV-02 | low | The action endpoint buffers the whole request before enforcing its size limit |
| GIT-01 | low | The local base-object shortcut leaves Git replacement objects enabled |

## Findings in detail

### VER-06 · high · Base controls in the execution checkout

The verify pipeline passes the base runner spec to the provider. The provider stages the entire head tree and commands run with that tree as their working directory. A maintained command that refers to a helper or policy under `.factory/` therefore reads the head copy. The example workflow's hard protected-path gate usually stops such an edit in the static tier. Other valid workflows can use a different path set or enforcement level. [Verifier construction](../../packages/verify/src/evaluators.ts#L111), [archive creation](../../packages/verifier/src/checkout.ts#L95), [command execution](../../packages/verifier/src/command.ts#L50)

The test reads an inert policy marker from the actual command workspace. It expected base text `version 1` and read `version 2`. Give runner setup and gate commands a read-only base-revision location for factory controls and bind supported control references there. Preserve the original head tree separately for gates that must inspect the proposed change. [VER-06 test](../../packages/verify/test/review/p1-r1a-control.test.ts)

### GATE-01 · high · Mutable policy inputs

The normal shortcut consults the historical artifact hash before matching intake. Even when the caller explicitly reruns one gate, other cache entries use only the spec digest, artifact hash and base SHA. The git pointer excludes the title, body and labels. Policy, scope and judge evaluators can read these fields. A maintainer changing a title or applying a label can leave the earlier decision in effect. [Shortcut](../../packages/verify/src/pipeline.ts#L156), [cache key](../../packages/gates/src/engine.ts#L499), [policy bindings](../../packages/gates/src/builtin/cel-scope.ts#L46), [git pointer](../../packages/github/src/change.ts#L73)

The test corrects a title that previously failed policy, then reruns a separate gate. The pass still returns `failed`. Match the current intake source before deduplication and persist a digest of the effective plan and relevant mutable gate inputs. Use that digest for both pass reuse and per-gate cache decisions. [GATE-01 test](../../packages/verify/test/review/p1-r1a.test.ts#L222)

### VER-01 · high · Completion precedes settlement and publication

The engine commits `gate.pass_completed` before the pipeline appends the stage outcome, changes run status, builds the card and finishes the check. The first event alone makes a subsequent verification return `already_verified`. Check-run creation and completion failures also produce only warnings. A temporary forge failure can therefore survive a normal retry after the forge recovers. [Completion event](../../packages/gates/src/engine.ts#L687), [early return](../../packages/verify/src/pipeline.ts#L164), [settlement and publication](../../packages/verify/src/pipeline.ts#L393)

One test interrupts immediately before settlement, creates a fresh verifier over the same store and gets a run still in `verifying`. Another fails one PATCH and gets a check still `in_progress` after retry. Persist the pass summary, check ID and remaining publication work. Resume the missing steps idempotently before acknowledging completion. This preserves completed gate work and avoids adding duplicate annotations or checks. [Lifecycle test](../../packages/verify/test/review/p1-r1a.test.ts#L94), [publication test](../../packages/verify/test/review/p1-r1a.test.ts#L110)

### VER-03 · high · Returning to a previously seen head

The verified map retains every artifact's outcome. Its hit path returns before recording which artifact is current. A PR goes from head A (failed) to B (satisfied), then its branch is restored to A. The board still says `awaiting_approval` for B. A CLI reading A's historical result can give a different answer. [Run state](../../packages/verify/src/state.ts#L54), [historical shortcut](../../packages/verify/src/pipeline.ts#L164)

The SQLite test expected `blocked` after restoring A and got `awaiting_approval`. Track the current artifact independently of its evaluation history and record every change of head, including a return. Reuse valid evaluation results only after reconciling the run, card and check with that head. [VER-03 test](../../packages/verify/test/review/p1-r1a.test.ts#L136)

### ACT-01 · high · Git missing from the Action runner

The supplied image installs workspace dependencies and copies the Bun and Node executables onto the Python slim image. The example runner invokes this repo's test suite, whose fixtures start Git to create repositories. The host runner's Git installation is outside the verifier container. This blocks the supplied dogfood configuration even for a correct PR. [Final image stage](../../action/runner/Dockerfile#L14), [test gate](../../examples/runners/factory-ci.yaml#L21), [fixture dependency](../../packages/verify/test/support.ts#L39)

The image built successfully. In the resulting container, the probe printed `1.4.5`, `v24.22.3`, then `git: not found` and exited 127. Install Git in the final image and exercise the repository's actual test command against that image before the live Action run. [ACT-01 test](../../packages/cli/test/review/p1-r1a-action.test.ts)

### APP-01 · medium · Credential endpoint diagnostics

The conversion client includes the forge's free-form error message in its printable error. A GHES gateway or upstream error handler that quotes a conversion code can thus send it to the CLI's error output. Control-character removal and length limits leave the code intact. [Conversion error](../../packages/github-app/src/conversion.ts#L59), [error formatting](../../packages/github-app/src/http.ts#L31)

A fake 404 echoes a deliberately fake code. Its presence in the returned diagnostic fails the redaction assertion. Return the status and locally generated guidance for credential-bearing requests. Apply the same rule to installation lookup's authenticated error path. [APP-01 test](../../packages/github-app/test/review/p1-r1a.test.ts)

### SRV-01 · medium · Static-root containment

Path normalization handles dot segments, but the final `stat` and file read follow symbolic links. A linked asset directory in the served build can expose files outside the selected root to a client that can reach the loopback server. Host, Origin and CSP checks address different boundaries. [Path resolver](../../packages/server/src/static.ts#L60), [file read](../../packages/server/src/static.ts#L48)

The resolver accepted a directory whose physical location was a sibling of the web root. The test uses empty temporary directories and inspects only directory metadata. Enforce physical containment on the actual file opened, including the SPA fallback. Account for replacement between the containment check and open if concurrent writers are supported. [SRV-01 test](../../packages/server/test/review/p1-r1a.test.ts)

### CARD-01 · medium · Two hashes for one piece of evidence

The published card hashes engine rows containing fields such as `detail` and `reproduce`. The result event omits them. The server reconstructs a smaller row and hashes that instead. The hashes disagree for an ordinary failed size gate, so an operator cannot match the evidence named on GitHub to the evidence in the web app by digest. [Engine row](../../packages/gates/src/enforce.ts#L109), [result event](../../packages/gates/src/engine.ts#L564), [server row](../../packages/server/src/projection.ts#L377), [published hash](../../packages/verify/src/card.ts#L79)

The test compares the published check's hash with the API projection built from the same SQLite events. They differ. Persist the canonical rows or their content-addressed snapshot once and have both consumers use it. Share row ordering and the effective waiver/resolution rules when replaying older events. [CARD-01 test](../../packages/verify/test/review/p1-r1a.test.ts#L236)

### CARD-02 · medium · An advisory uncertainty blocks the forge check

The engine correctly marks an uncertain advisory judge as advisory and satisfies the pass. The publisher inspects every active gate for `inconclusive` before its advisory handling and sets the check conclusion to `action_required`. That conclusion is outside the passing conclusions for a required check. A PR can therefore have satisfied mandatory gates and still wait on a judge that the workflow made advisory. [Engine enforcement](../../packages/gates/src/enforce.ts#L40), [check conclusion](../../packages/github/src/check-runs.ts#L15)

The fake judge returned a schema-valid inconclusive verdict. The actual pipeline reported `satisfied`, then published `action_required`. Derive the conclusion from enforcement and the effective result, returning a nonblocking conclusion for an advisory-only issue. This fix belongs in the GitHub package reviewed by the sibling lane. [CARD-02 test](../../packages/verify/test/review/p1-r1a.test.ts#L252)

### CLI-01 · medium · Check writes disabled for the selected token

With `GITHUB_TOKEN` set and no explicit App slug, `factory up --verify` chooses a read-only provider. Its client rejects the POST locally, even if the actual token has check-write permission. `gate run` constructs a write-capable provider for the same environment setting. Operators can see a successful local verification and have no check on the PR. [Token selection](../../packages/cli/src/up-verify.ts#L37), [write guard](../../packages/github/src/client.ts#L70), [gate command's selection](../../packages/cli/src/gate.ts#L96)

The selected provider returned `Read-only token provider` against a writable fake forge. Share the check-publishing authentication path, or require a suitable App explicitly when the selected credential only supports polling. [CLI-01 test](../../packages/cli/test/review/p1-r1a.test.ts#L10)

### VER-02 · medium · Interrupted intake conflicts with itself

The initial facts are committed one command at a time. If only `work_item.created` commits, the run stream is empty at restart. The verifier builds the same receipt key with a new `createdAt`. SQLite compares the complete command body and correctly reports a conflict. Every later clock tick has the same problem. [Initial facts](../../packages/verify/src/pipeline.ts#L204), [append loop](../../packages/server/src/core-source.ts#L95), [receipt comparison](../../packages/core/src/engine.ts#L114)

The fault-injection test commits the first fact and advances the clock by one second. Retry returns `work_item.created: key-conflict`. Commit run initialization atomically, or persist the original fact bodies and replay those exact values until initialization completes. [VER-02 test](../../packages/verify/test/review/p1-r1a.test.ts#L118)

### VER-04 · medium · Two reports of the same resolution

The receipt key identifies the resolution and head, while the body includes the observer and optional metadata. A webhook confirming the same merge as the poller gets `key-conflict`. The existing resolution test repeats the same observer against a memory log that discards duplicate keys without comparing the command. [Resolution payload](../../packages/verify/src/resolution.ts#L65), [memory receipt](../../packages/verify/src/log.ts#L62), [existing test](../../packages/verify/test/resolution.test.ts#L85)

The review test uses real SQLite receipts and changes only `observedVia`. The second call returns an error. Recognize an existing matching resolution as success, complete any missing terminal transition, and persist additional observer details separately if needed. [VER-04 test](../../packages/verify/test/review/p1-r1a.test.ts#L151)

### VER-05 · medium · Reopening a pull request

Closing a PR records `rejected`. Verifying after a reopen rejects every new head because the computed run ID is fixed per PR and the verifier refuses terminal runs. The example workflow subscribes to `reopened`, so the laptop and a fresh Action store can disagree about whether verification is possible. [Identity rule](../../packages/verify/src/contract.ts#L70), [terminal guard](../../packages/verify/src/pipeline.ts#L158), [workflow trigger](../../action/examples/factory-gates.yml#L15)

The test records a close, presents the open PR at a new head and gets `a reopened PR needs a new run`. Define a reopen transition for the existing identity or introduce a deterministic lifecycle generation shared by all callers. Include close/reopen/merge in the ledger rules. [VER-05 test](../../packages/verify/test/review/p1-r1a.test.ts#L160)

### VER-07 · medium · Concurrent attempts share receipt keys

The next attempt is the observed stage-start count plus one. There is no atomic claim between the read and initial append. Two calls can allocate the same pass. The poller's busy map serializes work for one PR within one poller, and the SQLite lock limits independent processes. The shared verifier function still accepts overlapping calls. The plan already identifies this gap. [Attempt allocation](../../packages/verify/src/pipeline.ts#L186), [poller guard](../../packages/intake/src/index.ts#L120)

Two callers read the same starting snapshot and use distinct clocks. One succeeds and the other gets an intake receipt conflict. Atomically claim the PR attempt before side effects and coalesce a duplicate request or return an explicit busy response. [VER-07 test](../../packages/verify/test/review/p1-r1a.test.ts#L177)

### EVD-01 · medium · Partial blobs survive retries

The sink writes directly to the final content-hash filename and treats any `EEXIST` as success. If the process stops after file creation and before the bytes are complete, every later retry can publish a link to truncated evidence. A concurrent reader can likewise see the final name while the initial write is in progress. [Evidence writer](../../packages/verify/src/evidence.ts#L41)

The test models an interrupted write with a zero-byte file in a temporary evidence directory. Retrying reports the full hash and leaves the file empty. Publish a completed temporary file atomically and verify or repair existing content before issuing its link. [EVD-01 test](../../packages/verify/test/review/p1-r1a-evidence.test.ts)

### JDG-01 · medium · Missing CEL wiring

The Wave 1 integration note calls for a CEL evaluator for judge `pass_when`. The CLI creates a proxy model and catalog, and both verification entry points pass them through without a CEL evaluator. A correctly configured soft-mandatory judge can pay for a valid answer twice and still block as a gate error. [CLI configuration](../../packages/cli/src/gate.ts#L176), [evaluator assembly](../../packages/verify/src/evaluators.ts#L92), [judge decision](../../packages/judge/src/evaluator.ts#L302)

The test preserves the CLI wiring and substitutes a fake model. A verdict with confidence 0.9 and policy `confidence >= 0.8` returns `error` instead of `pass`. Wire the shared CEL implementation with the same result declarations as validation and detect invalid configuration before a model call. [JDG-01 test](../../packages/cli/test/review/p1-r1a.test.ts#L22)

### LED-01 · medium · Entry and run identities can disagree

The parser validates the shape of each ID separately. It accepts a syntactically valid `le_other` on the record for `r_example`. Import merges by entry ID, so a stale exporter or a hand-edited file can duplicate one run or replace an unrelated entry. The existing invalid fixture uses `entry-1`, which only exercises the prefix rule. [Import parser](../../packages/ledger/src/jsonl.ts#L44), [identity derivation](../../packages/ledger/src/entries.ts#L36), [invalid fixture](../../packages/ledger/test/fixtures/invalid/ledger-entry-id-not-derived.yaml)

The test starts with a projected entry that parses successfully. Changing only the ID still produces zero line errors. Check `entry.id === entryIdFor(entry.runId)` at the import boundary and wherever imported facts can enter independently. [LED-01 test](../../packages/ledger/test/review/p1-r1a.test.ts)

### LED-02 · medium · The final head SHA is discarded

Resolution always supplies `headSha`, but its artifact hash is optional. The reducer retains only the optional hash. When a caller reports a merge at a different SHA without the hash, the ledger counts zero additional edits. This inflates untouched acceptance in Insights. The poller normally supplies a hash, which is why its ordinary merge case passes. [Resolution contract](../../packages/verify/src/resolution.ts#L14), [ledger reducer](../../packages/ledger/src/reduce.ts#L354), [edit calculation](../../packages/ledger/src/entries.ts#L91)

The test verifies B, reports a merge at E and gets `accepted_untouched`. Preserve the resolution SHA and compare it with the verified git manifest, or require the full artifact identity from callers before classifying the merge. [LED-02 test](../../packages/verify/test/review/p1-r1a.test.ts#L210)

### WEB-01 · medium · Snapshot cursor discarded

The API supplies an event-head header for snapshot-then-stream. The HTTP client parses the JSON and loses the header. The initial EventSource therefore asks for the entire history. The live hooks request a snapshot on each delivered event and coalesce only while a load is pending. On a long-lived factory this repeatedly reads, sends and processes old events each time a view opens. [API contract](../../packages/contracts/src/api.ts#L21), [snapshot reader](../../apps/web/src/data/http-client.ts#L166), [stream construction](../../apps/web/src/data/http-client.ts#L215), [live hook](../../apps/web/src/data/react.tsx#L132)

After a successful runs snapshot with head `local:112`, the first subscription had no cursor. Retain the snapshot head for the corresponding subscription, sequence the initial snapshot and subscription, and use a fresh snapshot to recover from an expired cursor. [WEB-01 test](../../apps/web/test/review/p1-r1a.test.ts)

### SRV-02 · low · The request limit applies after buffering

The action route reads the entire request as text, allocates a second UTF-8 representation, then checks its 16 KiB cap. A local client sending an oversized request can consume memory in proportion to its body before receiving 413. Enforce a byte limit while reading and cancel the body when it is exceeded. The existing response-size check establishes the HTTP status only. Assessed by source inspection. [Action body handling](../../packages/server/src/app.ts#L193)

### GIT-01 · low · Local object substitution

When a developer's clone already has the base SHA, the tree reader uses that clone's object view. Its sanitized Git environment omits `GIT_NO_REPLACE_OBJECTS`. A maintainer's local replacement refs can therefore make the same SHA resolve to different policy bytes on their laptop and in a fresh Action checkout. This requires local repository state beyond the PR. Disable object replacement for all operations in the local-object fast path. Assessed by source inspection. [Git environment and local shortcut](../../packages/verify/src/git-tree.ts#L45)

## Reproduce the tests

Run this from the review commit in zsh. The temporary source tree keeps the review tests in the working checkout skipped. Both targeted test commands should report 20 failures on the reviewed implementation. The Action proof requires Docker.

```sh
source ~/.nvm/nvm.sh && nvm use
(
  set -e
  review_dir=$(mktemp -d)
  trap 'rm -rf "$review_dir"' EXIT
  git archive HEAD | tar -x -C "$review_dir"
  cd "$review_dir"
  docker build -f action/runner/Dockerfile -t sf-p1-r1a-runner:local .
  bun install --frozen-lockfile
  proofs=(apps/web/test/review/p1-r1a*.test.ts packages/{cli,github-app,ledger,server,verify}/test/review/p1-r1a*.test.ts)
  perl -pi -e 's/^it\.skip\(/it(/' "${proofs[@]}"
  node_status=0
  bun_status=0
  bun run test "${proofs[@]}" || node_status=$?
  bun test "${proofs[@]}" || bun_status=$?
  docker image rm sf-p1-r1a-runner:local
  (( node_status == 0 && bun_status == 0 ))
)
```

## What I checked and found sound

- The base tree reader requires a full SHA, writes regular blobs into a temporary tree, bounds file count and bytes, and disposes it after parsing. Missing named gates and runners stop plan resolution. The protected-paths gate examines both sides of a rename. The separate rubric reader explicitly requests the base revision.
- I exercised the actual Git auth callback with a counting fake provider. A different hostname, scheme or port made zero token requests. The canonical HTTPS origin, including an explicit default port, made exactly one. Both Git fetch implementations disable redirects and isolate fetch credentials from the verifier command environment.
- The engine's static, execution, external and judge ordering, mandatory-stop behavior, timeout handling, one transient error retry, and workspace cleanup have executable coverage. The full suite includes Docker passes over a local repository with successful and failed changes and a fake forge.
- The judge uses a fresh nonce absent from its untrusted text, separate system and user messages, a base rubric, and strict local output validation. The manifest callback binds loopback, validates Host and random state, rejects repeated callbacks in progress and uses redirect-disabled exchange. The POSIX store checks ownership and modes on the open file and publishes a private temporary file by rename.
- The server has exact loopback Host checks and a same-origin check on actions, a restrictive script CSP, and a paged, resumable SSE stream with backpressure. The projection exposes no credential store. The check renderer escapes Markdown table cells, caps output and sends findings as structured annotations. I inspected the web data mapping and the paths from mapped values into React.
- The CLI maps satisfied, failed, usage and error/inconclusive results to exit codes 0, 1, 2 and 3. Existing CLI tests include repeating a failed head and importing the same ledger file twice. [Command integration tests](../../packages/cli/test/gate.test.ts)
- SQLite driver selection stays in the entry points. The durability tests above ran against the appropriate real SQLite driver on each runtime. Ledger import's winner ordering and repeat-import tests pass for entries with consistent identities.

## Verification limits

All PR, check-run and model interactions were local fakes. Live GitHub/GHES manifest redirects, installation permissions, authenticated private-repository fetches, hosted Actions, and the behavior of a real model on untrusted prose remain for the owner. No live browser rendering or Postgres deployment was exercised in this review. The task board already tracks Action-only close events and the missing ledger home for judge calibration records.

The root `bun run check` passed, including lint, TypeScript and the web checks. Vitest on Node 24.22.3 reported 1,396 passed and 81 skipped. Bun 1.4.5 reported 1,400 passed and 82 skipped. Both totals include the 20 skipped review tests. A temporary Docker CLI wrapper gave the two inherited Docker fixtures the required `sf-p1-r1a-` resource prefix. The tests, Docker server and verifier commands otherwise ran normally. Production fixes belong to the lead and package owners. VER-06 crosses into the verifier workspace, CARD-02 into GitHub publishing, and a durable solution for CARD-01 may need a lead-owned catalog change.

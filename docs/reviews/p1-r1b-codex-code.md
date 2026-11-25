# P1-R1b: review of the Milestone 1a code written by Codex models

- **Scope:** `packages/verifier` (P1-02, P1-15), `packages/github` (P1-03), `packages/intake` and `packages/cli/src/github-app.ts` + `up-verify.ts` (P1-13), `packages/runs/src/catalog-boundary.ts` (P1-07; `packages/runs` has since been retired and replaced by `packages/workflow`), `packages/cel` and `go/cel-wasm` (P1-09), as merged on `main` at `0b67cc3`. Read against `packages/gates/src/contract.ts`, `packages/verify/src/contract.ts` and the Wave 2 schema additions.
- **Reviewer:** Claude Fable 5.2, for the lead to triage. No code under review was changed.
- **Date:** 2026-11-24.

## Summary

The parts that carry the security claims hold. I ran the real Docker box and looked inside it: no network, no mounts, no host environment, and nothing of the Git credential. The host-side checkout refuses every source but a clean HTTPS URL or a local path, and the `gitAuth` the CLI builds answers only for the forge's own origin. Containers and temporary directories are removed on success, timeout, abort (also while the container is still starting) and an engine timeout. Raw gitleaks output never leaves the scan box. The GitHub client keeps every request, including pagination links, on the API origin. CEL still type-checks declared fields next to `dyn`, and the checked-in Wasm rebuilds byte for byte from the Go source.

Three findings should be fixed before the live Milestone 1a check on a real repository:

1. **INR-01.** A pull request that is moved to another base branch keeps the gate results it got under the old base. The author can do that move. The gates and their configuration come from the base, so this is a way around them.
2. **GHR-01.** `required_checks` fails on the spot when a required check has no check run yet. CI creates some check runs late (this repository's own `CI passed` is one), and the poller verifies a head once, so the gate fails and stays failed.
3. **VFR-01.** A command's whole output is buffered in the factory's memory and then stored whole. 512 MiB of output took the process from 73 MiB to 1.1 GiB in 2.7 seconds. A pull request that prints in a loop takes `factory up` down, and the next start verifies the same head again.

Eight medium findings follow. Three of them will probably show up during the live check itself: `fail_to_pass` cannot pass when the new test needs a module or function that only exists on head (VFR-03); the poller prints "Verification failed" without the reason (INR-04); and one failed response from GitHub leaves the check run in progress for good (GHR-04).

One operational note for the live check: with `GITHUB_TOKEN` set in the shell, `factory up --verify` ignores the stored App and cannot write a check run (CLI-01). Pass `--app <slug>`.

## Findings

| ID | Severity | Finding |
|---|---|---|
| INR-01 | high | A pull request moved to another base branch keeps its old gate results |
| GHR-01 | high | `required_checks` fails at once when a required check has not been created yet |
| VFR-01 | high | Command output and test reports are held in memory and stored without a limit |
| VFR-02 | medium | `secret_scan` never scans a modified file that GitHub reports as binary |
| VFR-03 | medium | `fail_to_pass` cannot pass when the new test cannot load on base |
| VFR-04 | medium | The default verifier box runs as root with no memory or process limit |
| GHR-03 | medium | The change reader cannot return a file over 1 MiB, so one such file in a PR is a gate error |
| GHR-04 | medium | A failed response is never retried, and one leaves the check run in progress |
| INR-02 | medium | "Re-run" holds the HTTP request open until the whole verification ends |
| INR-03 | medium | A closed pull request that is reopened can never be verified again |
| INR-04 | medium | The poller drops the reason a verification failed and retries it forever |
| VFR-05 | low | `secret_scan` returns `error` for a modified file that is not UTF-8 |
| VFR-06 | low | A tree with an absolute symlink cannot be verified by any execution gate |
| VFR-07 | low | A killed factory process leaves its containers and checkouts behind |
| GHR-02 | low | `required_checks` read from branch protection waits on the factory's own check run |
| GHR-05 | low | A pull request title can put a link or a mention on the evidence card |
| GHR-06 | low | The check run does not show the isolation tier, and local mode prints no warning |
| GHR-07 | low | Waiting on external checks costs about 1,440 API requests an hour per gate |
| INR-05 | low | One pull request the poller cannot parse hides every pull request in the repository |
| INR-06 | low | A rate-limit deadline from a response header is taken without a bound and saved |
| CLI-01 | low | With `GITHUB_TOKEN` set, `factory up --verify` skips the stored App and cannot write the check run |
| CEL-01 | low | The cost limit does not count `+` on dynamic operands |
| CEL-02 | low | A schema that refers to itself several times expands into a declaration too large to use |
| TEST-01 | test | 13 of 18 mutations of security and correctness guards pass the existing tests |
| TEST-02 | test | The Docker test never runs the default image, and no test covers the authenticated fetch |

### How to run the proofs

Each proof is an `it.skip` with the finding ID at the start of its name, in four files:

- `packages/verifier/test/review/p1-r1b-verifier.test.ts` (VFR-01 to VFR-05, 7 tests)
- `packages/github/test/review/p1-r1b-github.test.ts` (GHR-01 to GHR-05, 5 tests)
- `packages/intake/test/review/p1-r1b-intake.test.ts` (INR-01 to INR-05 and CLI-01, 6 tests)
- `packages/cel/test/review/p1-r1b-cel.test.ts` (CEL-01, CEL-02, 2 tests)

To see one fail, change `it.skip(` to `it(` on that test. To see all of them fail:

```sh
source ~/.nvm/nvm.sh && nvm use
sed -i '' 's/it\.skip(/it(/' packages/*/test/review/p1-r1b-*.test.ts
bun run test packages/verifier/test/review packages/github/test/review packages/intake/test/review packages/cel/test/review   # Node: 20 failed
bun test packages/verifier/test/review packages/github/test/review packages/intake/test/review packages/cel/test/review       # Bun: 20 fail
git checkout packages/*/test/review
```

I ran all 20 un-skipped on Node 24.22.3 (Vitest 5.1.1) and on Bun 1.4.5. Each fails on the assertion it is meant to fail on; the value it got is in a comment above that assertion. None needs Docker or the network. Every high and medium finding has a proof. Five low findings have one too, because it was cheap.

The VFR-03 reports are not invented. I ran the real gate with `isolation: "local"` against real pytest 9.0.3, Vitest 5.1.1 and Go 1.24.1, and copied the reports they wrote into the test, shortened.

---

### INR-01 (high): a pull request moved to another base branch keeps its old gate results

**Where:** `packages/intake/src/github.ts:141` (the fingerprint), `packages/intake/src/index.ts:142-143` (re-verify only when it changes).

**What is wrong.** The poller verifies a pull request again when its fingerprint changes. The fingerprint is `[head SHA, labels, author, draft]`. The base branch is not in it. Three things depend on the base:

- The configuration. `.factory/` is read "from the pull request's base revision, never its head" (`packages/verify/src/config.ts`).
- The diff. `protected_paths`, `diff_limits`, `secret_scan` and `fail_to_pass` all judge the change against the base.
- The artifact. `artifactHash` covers `baseRef` and `baseCommit` (`packages/github/src/change.ts:73-84`), so by the factory's own identity rule a new base is a new artifact version, and §5.5 says a new version runs all of its gates again.

The check run sits on the head commit, which does not change when the base does.

**Failure scenario.** The author of a pull request can edit its base branch.

1. A contributor opens a pull request from `feature` into a branch whose gates are weaker than `main`'s. That can be an old `release/1.x` whose `.factory/` predates a gate. It can be a branch the contributor pushed, with a `.factory/` whose one gate always passes and whose intake source matches every author. Or it can be a branch that already contains most of the change, so the diff the gates see is one harmless commit.
2. The factory verifies it. "Factory gates: success" lands on the head commit.
3. The contributor edits the base to `main`. The head is the same commit.
4. The poller lists the pull request, sees the same fingerprint and does nothing. The run stays `awaiting_approval` with the old evidence card. Branch protection on `main` that requires "Factory gates" is satisfied.

`main`'s gates never ran, and `main`'s protected paths were never compared with the diff against `main`. Nothing in the web app or on GitHub says so.

A base branch that moves forward has the same effect in a milder form: a pull request verified before `main` tightened a gate keeps its green check until its next push.

**A variant the fingerprint does not cover.** Two pull requests with the same head commit and different bases each get a check run named "Factory gates" on that one commit. Branch protection reads the latest. This lives in the pipeline (P1-12), outside the code I reviewed; the lead should pass it on. Intake also has no way to say which base branches are verified: the filter keys are `labels`, `authors` and `repos`.

**Proof.** `INR-01`: verify a pull request into `release`, change its base to `main`, poll twice. Expected two verifications, got one.

**Suggested fix.** Put `base.ref` and `base.sha` in the fingerprint, so a retarget is a new observation and the pipeline (which already treats the new `artifactHash` as a new version) opens a fresh in-progress check run. Then decide whether a moving base should re-verify every open pull request, or whether GitHub's "require branches to be up to date" is the answer for that case. Consider a `filter.base` key, so only pull requests into listed branches are verified at all, and a check name or check-run `external_id` that carries the base.

---

### GHR-01 (high): `required_checks` fails at once when a required check has not been created yet

**Where:** `packages/github/src/gates.ts:122-123`.

**What is wrong.** For each required check the gate looks for a check run or a status with that name on the head commit. If there is none and the gate is `builtin.required_checks`, it returns `fail` on the first look. An `external_check` in the same position waits (line 126). §5.5 puts required CI in the external tier, "waited on with a timeout", and "fails closed if a required check is missing" is a statement about the end of that wait.

**Failure scenario.** The poller sees a new head within 30 seconds of the push. Static gates take milliseconds and the execution tier can take seconds. GitHub creates the check run for an Actions job when the job is queued, and a job behind `needs:` is not queued until the jobs before it finish. This repository's required check is such a job: `CI passed` (`.github/workflows/ci.yml:362-365`) needs every other job.

So on this repository, with `checks: ["CI passed"]`, the gate reports "Missing required check: CI passed" whenever it runs before CI is nearly done, which is almost always. The pass ends `failed`, the run is `blocked: gate_failed` and the check run says failure. The poller verifies a head once, so the result stays wrong after CI goes green, until someone clicks Re-run. The GitHub Action has the same problem, because `factory gate run` is itself a job in the workflow whose checks it waits for.

Even without `needs:`, there is a race of a few seconds between a push and the first check runs appearing.

**Proof.** `GHR-01`: the check run appears 100 ms after the gate starts, with a 2-second timeout. Expected `pass`, got `fail` at once. The existing test for an absent check (`checks: ["absent"]` gives `fail`) passes either way.

**Suggested fix.** Treat a missing check like a pending one until the gate's timeout, then fail with "Missing required check: …". If a quick answer for a misspelled name matters, add a short grace period instead of none.

---

### VFR-01 (high): command output and test reports are held in memory and stored without a limit

**Where:** `packages/verifier/src/workspace.ts:80-84` and `:110-129` (`collect`, then `evidence.put`); `packages/verifier/src/fail-to-pass.ts:117` and `packages/verifier/src/workspace.ts:288` (the report file is read whole).

**What is wrong.** `outputLimitBytes` (64 KiB) caps what the gate is handed. Before that, both streams are collected into memory in full, and after it both are given to the evidence sink in full. The JUnit or Go report has no cap either: it is read into one buffer, decoded to a string and parsed into an array of test cases.

**Measured.** In the real Docker box, `head -c 536870912 /dev/zero` (512 MiB) finished in 2.7 seconds. The factory process went from 73 MiB to 1,107 MiB resident, and the evidence sink received all 512 MiB. That is about 190 MiB a second, and gate timeouts are minutes long.

**Failure scenario.** A test in a pull request logs in a loop. That needs no bad intent: an agent's test that prints inside `while True` does it. `factory up` runs out of memory. When it starts again, the cursor says that head was never finished, so the poller verifies it again and the process dies again, for as long as the pull request is open. Each kill also leaves a container and a checkout behind (VFR-07).

Short of a crash, the evidence directory grows by the full output of every command of every gate, and nothing prunes it.

**Proof.** `VFR-01`: a fake sandbox whose command prints 64 MiB. The value returned to the gate is 64 KiB, and the largest evidence entry is 67,108,864 bytes; the test asks for at most 16 MiB.

**Suggested fix.** Bound the read, not the result. Keep the first few MiB of each stream, count and drop the rest, and say so at the end of the stored log. Past a hard limit, kill the command and fail the gate with "output limit exceeded". Refuse a report file over a fixed size before reading it. The 16 MiB in the test is a placeholder for whatever limit is chosen.

---

### VFR-02 (medium): `secret_scan` never scans a modified file that GitHub reports as binary

**Where:** `packages/verifier/src/secret-scan.ts:125-129`; the flag comes from `packages/github/src/change.ts:69`.

**What is wrong.** The gate scans added files whole, and the added lines of modified files that are not binary and have at least one addition. A modified file with `binary: true` is skipped, and so is a renamed file with no additions. `binary` means: no patch and zero additions and deletions in the pull request's file list. If nothing is left, the gate returns `pass` with "No added content to scan".

Git and GitHub call a file binary when it has a NUL byte in its first 8,000 bytes, or when `.gitattributes` says `-diff` or `binary`. UTF-16 text counts too. So a change to such a file passes the scan unread, and the result does not say that anything was skipped. gitleaks itself would read most of these files: it skips by file type, not by NUL bytes.

**Failure scenario.** A pull request changes `config/settings.py`, which has (or gains) a NUL byte in a comment near the top, and adds a credential lower down. Or an agent edits a UTF-16 `.reg` or `.config` file. `secret_scan` is `hard_mandatory` and green.

**Proof.** `VFR-02`: one modified binary file holding a token-shaped string. Expected the file to be handed to the scanner, got `pass`, "No added content to scan" and no call to the workspace at all.

**Suggested fix.** Scan a changed binary file whole, as an added file already is. If some files are still left out, name the count in the summary so a pass cannot be read as "everything was scanned".

---

### VFR-03 (medium): `fail_to_pass` cannot pass when the new test cannot load on base

**Where:** `packages/verifier/src/fail-to-pass.ts:184-205` (how the base run is judged) and `:233-241` (matching by test identity).

**What is wrong.** The gate counts a base test as "failed" only when the report has a `<failure>` for a test that then passes on head under the same identity. The commonest fail-to-pass change does not look like that: the new test imports something the change adds, so on base the test file does not load at all. I ran the real gate on three such changes:

| Change | Base report | Gate result |
|---|---|---|
| pytest: `from calc import mul`, and `mul` is new | `<error message="collection failure">`, exit 2 | `error`: "Base test run did not establish a test regression" |
| Vitest: `import { mul } from './mul.js'`, and `mul.js` is new | one file-level entry `mul.test.js / mul.test.js` with a `<failure>` | `fail`: "Changed tests did not pass on head" (it waits for that file-level entry to pass on head) |
| Go: the test calls `Mul`, which is new | `build-output` and `build-fail` events, no test events | `inconclusive`: "Base test run had no executed tests" |

The same Vitest change written as a new export of an existing module passes, because the import succeeds and the call throws inside the test. So the outcome depends on how the change is laid out, not on whether the test proves it.

For a mandatory gate these three results block the run as `gate_error` (owned by the workflow maintainer), `gate_failed` and `awaiting_input`. §5.5 says only that the tests "run on the base and must fail, then pass on head".

The existing unit test "does not count collection errors as a failing assertion" pins the pytest behaviour on purpose. I think the caution is meant for a broken image, where nothing can run. But a head run that passes in the same image shows the image works.

**Proof.** Three tests tagged `VFR-03`, one per framework, each replaying the reports the real tools wrote. Expected `pass` each time.

**Suggested fix.** Count a test file that errors or fails to build on base as failing on base, provided tests from that same file then run and pass on head. Match by file when the base report has only a file-level entry. Keep `error` for the case where head cannot run either.

---

### VFR-04 (medium): the default verifier box runs as root with no memory or process limit

**Where:** `packages/verifier/src/workspace.ts:144-184` (resources reach the box only when the runner sets them); `packages/sandbox/src/docker.ts:28-40` (the `docker run` arguments).

**What is wrong.** I started the real box with the default image and no runner, then inspected it:

- `docker inspect`: `Memory=0`, `PidsLimit=<nil>`, `CapDrop=[]`, `SecurityOpt=[]`, `ReadonlyRootfs=false`, `User=""`.
- Inside: `uid=0`, the default capability set (`CapEff: 00000000a80425fb`), `NoNewPrivs: 0`, `memory.max` and `pids.max` both `max`, and `/` writable.

What it gets right: `NetworkMode=none`, no mounts, and an environment with nothing from the host.

**Failure scenario.** The box exists to run code from pull requests the maintainer has not read. A fork bomb, a test that allocates without end, or one that fills the disk is limited only by the host: on Linux that is the machine's process table and memory; on macOS it is Docker's VM, shared with every other container. The gate timeout ends it, but minutes later. Root with default capabilities and no `no-new-privileges` is also the widest surface for a kernel or runtime escape that a default container offers.

**Proof.** `VFR-04`: with no runner, the spec the verifier hands the sandbox provider has `network: deny-all` (holds) and no memory limit (the test asks for one). The process limit, the user and the capabilities are not in `SandboxSpec` at all, so the test cannot ask for them; the `docker inspect` output above is the evidence.

**Suggested fix.** Give the verifier default limits (memory and CPUs) when the runner sets none. In the Docker adapter, always pass `--pids-limit`, `--cap-drop=ALL` and `--security-opt=no-new-privileges`, and run as a non-root user where the image allows it. The adapter is in `packages/sandbox`, outside the listed scope, but it is what the verifier's isolation rests on.

---

### GHR-03 (medium): the change reader cannot return a file over 1 MiB

**Where:** `packages/github/src/change.ts:170-181`.

**What is wrong.** `readFile` uses the contents API with the JSON media type, which inlines up to 1 MiB. For a larger file it throws. The lead chose a throw over `null` in the P1-03 review, which is right for the contract. The consequence was not followed through: `secret_scan` reads every added or modified file through this reader, and `fail_to_pass` reads every changed test and each `package.json` above it.

**Failure scenario.** A pull request regenerates `package-lock.json`, which is often between 1 and 3 MiB. `secret_scan` throws inside the evaluator. The throw is not a `VerifierError`, so the result is `error` with the summary "Verifier operation failed" and no file name. The engine retries once, gets the same, and a mandatory gate blocks the run as `gate_error`, owned by the workflow maintainer. Every pull request that touches that file ends the same way.

**Proof.** `GHR-03`: the fixture already has a file of 1 MiB + 1 byte at head. Expected its bytes, got "large is larger than the 1 MiB the GitHub contents API returns".

**Suggested fix.** Request the raw media type (`application/vnd.github.raw`), which serves files up to 100 MiB, or read the blob. Set a limit of the factory's own choosing and name the file when it is passed. The fake needs the same route.

---

### GHR-04 (medium): a failed response is never retried, and one leaves the check run in progress

**Where:** `packages/github/src/client.ts:105-122` (only rate-limit responses are retried; a thrown `fetch` returns a failure); `packages/verify/src/pipeline.ts:435-438` (the caller logs a warning).

**What is wrong.** The client retries a 403 or 429 that carries rate-limit headers. A 500, 502 or 503, a reset connection or a timeout is returned as a failure the first time. `finishCheckRun` is written to be resumed (it reads the annotation count GitHub acknowledged), but nothing calls it a second time.

**Failure scenario.** GitHub answers the final PATCH with a 502. The pipeline warns "could not finish the check run" and returns `verified`. The poller marks the head done. The "Factory gates" check stays "in progress" on the pull request, which blocks a merge that requires it, and nothing completes it until the next push or a manual Re-run. The same single failure on a read (the pull request, its file list, a file) turns the verification or a gate into an error.

**Proof.** `GHR-04`: one injected 502 on the PATCH. Expected the check run completed, got `{ ok: false }` and a check run still `in_progress`.

**Suggested fix.** Retry 5xx responses and network errors two or three times with a short backoff, for GET and for this PATCH (it is safe to repeat: the offset comes from the server). In the pipeline, treat an unfinished check run as work still owed.

---

### INR-02 (medium): "Re-run" holds the HTTP request open until the whole verification ends

**Where:** `packages/intake/src/index.ts:248` (`rerun` returns the verification's own promise); `packages/cli/src/up-verify.ts:147-148`; `packages/server/src/app.ts:208`; `packages/server/src/serve-bun.ts:9` (`idleTimeout: 60`).

**What is wrong.** `rerun` returns `start(...)`, which settles when the verification is over. `factory up` hands that promise to the server, which awaits it before answering `POST /api/v0/runs/:id/actions`. The API contract says 202 means accepted.

**Failure scenario.** Someone clicks Re-run on a run whose gates take five minutes. The request sits with no bytes flowing. Under Bun, the runtime the binary ships with, the server drops a connection that is idle for 60 seconds, so the web app shows a failed request while the re-run carries on. A second click answers "Verifier is busy; retry later".

**Proof.** `INR-02`: with the verification held open, `rerun` has not answered after 300 ms. Expected `{ ok: true }`.

**Suggested fix.** Answer once the verification has been queued. Refusals that are known up front (busy, no open pull request, rate limited) can still be returned at once; a skip discovered later belongs in the run's events.

---

### INR-03 (medium): a closed pull request that is reopened can never be verified again

**Where:** `packages/intake/src/index.ts:142-143` (a reopened pull request is queued again); `packages/verify/src/pipeline.ts:159-163` (the pipeline refuses).

**What is wrong.** Two lead decisions meet here. A close ends the run as `rejected` (Wave 2 decisions), and a pull request has exactly one run (the identity rules in `packages/verify/src/contract.ts`). When the pull request is reopened, the poller asks for a verification, and the pipeline answers `{ ok: false, error: "run r_… has already ended (rejected); a reopened PR needs a new run" }`. There is no way to make a new run: its id is fixed by the pull request's number. The poller treats the answer as an infrastructure failure and asks again with a backoff of up to 17 minutes, for as long as the pull request stays open.

**Failure scenario.** A contributor closes and reopens a pull request, which is a common way to start CI again. From then on it gets no "Factory gates" check on any new push. If that check is required, the pull request can never merge. `factory up` prints "Verification failed for owner/repo#12" every few minutes without the reason (INR-04).

**Proof.** `INR-03` runs the real pipeline behind the poller: verify, close, deliver the resolution, reopen, poll. Expected the last verification to succeed, got the error above.

**Suggested fix.** This is a contract decision for the lead. Either a close is not final (the run goes to a waiting status and only a merge ends it, or a reopen moves `rejected` back to `verifying`), or the run id gains a generation counter. Until then the poller should recognise this answer and stop asking.

---

### INR-04 (medium): the poller drops the reason a verification failed and retries it forever

**Where:** `packages/intake/src/index.ts:87` and `:101-102`.

**What is wrong.** When the verifier returns `{ ok: false, error }`, the poller throws a new error with the fixed text "Verification failed" and reports `Verification failed for <repo>#<n>`. The verifier's message is discarded. The poller then retries with a backoff that tops out at about 17 minutes and never gives up, whatever the cause.

**Failure scenario.** At the live check, the workflow name in the intake source has a typo, or `.factory/` at the base does not parse, or the App lacks a permission. The pipeline says exactly that in its error. `factory up` prints one line with no reason, and the same line again every few minutes. No check run appears, because these failures happen before one is opened, and no run appears in the web app.

**Proof.** `INR-04`: the verifier fails with "workflow verify.pull-request is not in .factory/workflows at the base revision". Expected that text in what the poller reports, got "Verification failed for acme/widget#1".

**Suggested fix.** Pass the message through (the pipeline's errors are written for people and hold no credentials). Stop retrying after a few attempts, or on errors the pipeline marks as permanent, and wait for a new head.

---

### VFR-05 (low): `secret_scan` returns `error` for a modified file that is not UTF-8

**Where:** `packages/verifier/src/secret-scan.ts:7` and `:80`.

**What is wrong.** To blank the unchanged lines of a modified file, the gate decodes it with a strict UTF-8 decoder. A Latin-1 or Shift-JIS source file makes that throw, and the gate reports `error`, "Verifier operation failed". Added files are passed as bytes and are fine.

**Proof.** `VFR-05`. Expected `pass` for a Latin-1 file with one added line, got `error`.

**Suggested fix.** Split on the newline byte and blank lines as bytes; no decoding is needed.

---

### VFR-06 (low): a tree with an absolute symlink cannot be verified by any execution gate

**Where:** `packages/verifier/src/workspace.ts:228`; the extraction is `tarfile.extractall(filter="data")` in `packages/sandbox/src/workspace-tools.ts`.

**What is wrong.** The `data` filter refuses a link to an absolute path or to a path outside the destination. That is the right refusal, but it fails the whole checkout. I committed `hostname-link -> /etc/hostname` on head: every command on head was rejected with `SandboxError: Sandbox transport operation failed`, and the command gate reported `error`, "Verifier operation failed". If the link is on the base branch, no pull request into it can pass an execution gate.

**Suggested fix.** Skip or neutralise such links during extraction and say so in the log, or report a clear `fail` that names the path.

---

### VFR-07 (low): a killed factory process leaves its containers and checkouts behind

**Where:** `packages/sandbox/src/docker.ts:28` (no `--rm`, no label); `packages/sandbox/src/reference.ts:151` (the lifetime is a timer inside the process); `packages/verifier/src/checkout.ts:43`.

**What is wrong.** Cleanup is sound while the process lives (see the end of this report). After `kill -9` of a process with one gate running, I found the container still up (`sleep infinity`) and the `agentrail-verifier-checkouts-*` directory still in the temp directory. `docker inspect` shows `Labels=map[]` and `AutoRemove=false`, and the next start does not look for leftovers. The `workload: verifier` label in the spec never reaches Docker.

**Suggested fix.** Label the containers, and on start remove any with the factory's label that are older than their lifetime. Give the container its own deadline (`sleep <ttl>` in place of `sleep infinity`).

---

### GHR-02 (low): `required_checks` read from branch protection waits on the factory's own check run

**Where:** `packages/github/src/gates.ts:90-110`; the check run is opened at `packages/verify/src/pipeline.ts:296`, before the gate pass.

**What is wrong.** §5.5 has the verify-only result "posted as a required check", so branch protection lists "Factory gates". When the gate takes its list from branch protection, that name is on it, and its check run is in progress because the pass has not finished. The gate waits for itself until the timeout and fails.

It is low because that path needs the App's Administration read permission, which neither preset grants, and listing checks in the gate is the default.

**Proof.** `GHR-02`. Expected `pass`, got `fail`, "External check wait timed out or was canceled".

**Suggested fix.** Drop the factory's own check name from the list.

---

### GHR-05 (low): a pull request title can put a link or a mention on the evidence card

**Where:** `packages/github/src/check-runs.ts:11-13` (`cell`).

**What is wrong.** `cell` escapes Markdown punctuation, so a title cannot build a table, an image or a `[text](url)` link. It leaves bare URLs and `@name` alone, and GitHub turns both into links. A title such as "Fix CI. Maintainers: approve at https://…/login" then appears, clickable, in the check that carries the factory's verdict.

**Proof.** `GHR-05`.

**Suggested fix.** Break autolinks in untrusted text (a zero-width space after `://` and after `@`), or put the title in a code span.

---

### GHR-06 (low): the check run does not show the isolation tier, and local mode prints no warning

**Where:** `packages/github/src/check-runs.ts:29-71`; `packages/verifier/src/workspace.ts:186-195`.

**What is wrong.** §5.3: "Isolation tiers are shown on every run". The evidence card carries `verifier.isolation`, and `renderEvidenceCard` does not print it, so a check run from `--isolation local` looks the same as one from Docker. At run time `factory gate run --isolation local` prints nothing about it; the warning exists only in the help text, the README and a comment in the Action example. In local mode the pull request's code runs as the user, can read `~/.config/agentrail/github-apps/*.json` (the App's private key) and has the network.

`factory up --verify` always uses Docker, which is right.

**Suggested fix.** Print the tier on the card. Print one line to stderr when local mode starts.

---

### GHR-07 (low): waiting on external checks costs about 1,440 API requests an hour per gate

**Where:** `packages/github/src/gates.ts:111-131`.

**What is wrong.** Each poll is at least two requests (check runs and statuses), every 5 seconds, with no conditional request. That is 24 a minute, 1,440 an hour, for each waiting gate of each pull request. An installation has 5,000 an hour. Two verifications with two waiting gates each use 5,760. When the limit is hit, the gate returns `error`, the retry gets the same, the run blocks as `gate_error`, and the poller, on the same token, stops for up to an hour.

**Suggested fix.** Send `If-None-Match` (a 304 is free) and back off the interval while nothing changes.

---

### INR-05 (low): one pull request the poller cannot parse hides every pull request in the repository

**Where:** `packages/intake/src/github.ts:122-130`.

**What is wrong.** The list is validated as a whole. One entry that fails (GitHub's schema allows `user: null` on a pull request) makes `list` throw. The poller reports "Could not list open PRs" on every scan and verifies nothing in that repository.

**Proof.** `INR-05`.

**Suggested fix.** Skip and report the one entry.

---

### INR-06 (low): a rate-limit deadline from a response header is taken without a bound and saved

**Where:** `packages/intake/src/github.ts:90-101`; `packages/intake/src/index.ts:61-67`.

**What is wrong.** `x-ratelimit-reset` and `Retry-After` set `throttle.until` with no upper bound, and the value is written to the cursor. I sent one 403 with a reset in the year 2100: the cursor held `2100-01-01`, and a poller started a simulated year later still made no request. A proxy error page or a clock fault is enough. Separately, a cursor file that is not valid JSON stops `factory up --verify` from starting ("JSON Parse error: Expected '}'").

**Suggested fix.** Cap the wait (GitHub's windows are an hour). Start from an empty cursor, with a warning, when the file cannot be read.

---

### CLI-01 (low): with `GITHUB_TOKEN` set, `factory up --verify` skips the stored App and cannot write the check run

**Where:** `packages/cli/src/up-verify.ts:38-43`.

**What is wrong.** Without `--app`, a `GITHUB_TOKEN` in the environment wins over the stored App. The README says so. But the token is wrapped in `staticToken`, which is read-only, so `startCheckRun` returns "Read-only token provider" and the evidence card is never posted. `factory gate run` wraps the same variable differently, with the comment "Not `staticToken`: that one is read-only, and the check run is a write." Many shells have `GITHUB_TOKEN` exported, so the 1a exit check can lose its check run with only a warning per verification to show for it.

**Proof.** `CLI-01`.

**Suggested fix.** Prefer a stored App when one matches. If the token stays first, say at start which credential is in use and that it cannot post check runs.

---

### CEL-01 (low): the cost limit does not count `+` on dynamic operands

**Where:** `go/cel-wasm/main.go:152` (`cel.CostLimit(maxCost)`).

**What is wrong.** cel-go charges string and list concatenation by size when the checker knows the operand types. Through `dyn` the overload is chosen at run time and the charge is close to nothing. With a 200,000-character string, `size(s + s + s + s)` is refused with `cost_limit` when `s` is declared a string, and returns 800,000 when it is read as `p.s` from a `map(string, dyn)`. Sixty terms built a 12 MB string in 49 ms under the 10,000-unit limit. `matches`, `contains` and comprehensions are still charged.

It is low because the expression comes from the base branch's `.factory/`, which is trusted, and the request and output limits (256 KiB each) bound the rest.

**Proof.** `CEL-01`.

**Suggested fix.** Add a size check on the result of `+` for dynamic operands, or note the gap next to the limits in the README.

---

### CEL-02 (low): a schema that refers to itself several times expands into a declaration too large to use

**Where:** `packages/cel/src/declare.ts:20` and `:100-103`.

**What is wrong.** `fromJsonSchema` follows `$ref` to a fixed depth of 16 with no memory of where it has been. Each reference costs two levels, so a schema with k references to itself becomes about k^8 nested records: 1.4 MB for a tree node with four links, 20 MB (and 0.6 seconds) for six. `compile` then fails with "CEL request exceeds 256 KiB", so every expression that reads that artifact is rejected by `factory validate`.

**Proof.** `CEL-02`.

**Suggested fix.** Remember the references on the current path and return `dyn` when one repeats.

---

### TEST-01: 13 of 18 mutations of security and correctness guards pass the existing tests

I changed one guard at a time and ran the packages that use it (Vitest on Node, Docker tests included). "Survived" means every test still passed.

| Mutation | Result |
|---|---|
| `fail_to_pass`: tests that already pass on base no longer fail the gate | survived |
| `fail_to_pass`: the head rerun happens in the used checkout, not a fresh one | survived |
| `secret_scan`: `--ignore-gitleaks-allow` removed (an inline `gitleaks:allow` would hide a finding) | survived |
| `secret_scan`: scanner findings outside the scanned files are accepted | survived |
| Verifier: asks for `allow-all` network instead of `deny-all` | survived |
| Verifier: `relativePath` accepts `..` | survived |
| Checkout: `http.followRedirects=false` removed from the authenticated fetch | survived |
| Checkout: `protocol.allow=always` | survived |
| Checkout: an HTTPS URL with embedded credentials is accepted | survived |
| `gitAuthFor`: answers for every origin | survived |
| Poller: a pagination link on another origin is followed | survived |
| Poller: verifications start while rate limited | survived |
| Poller: resolutions are written for pull requests the factory never verified | survived |
| GitHub client: `redirect: "follow"` | survived |
| Check run: `cell()` stops escaping Markdown | killed |
| `required_checks`: a pinned check may come from any app | killed |
| Webhook: any well-formed signature is accepted | killed |
| Checkout: both protocol settings removed (this also removes the `file` allowance, so local fetches fail) | killed |

The first row is the gate's central property, "must fail on base". Six rows are the guards between a credential and a host other than the forge. All of them are correct in the code today; nothing would notice if one were lost.

**Suggested fix.** One small test per surviving row. Most are a few lines against the fakes already in the repository.

### TEST-02: the Docker test never runs the default image, and no test covers the authenticated fetch

**Where:** `packages/verifier/test/docker.test.ts`, `packages/verifier/test/Dockerfile`.

- The fixture image ends with `USER 65534:65534`. The product default is `python:3.13-slim`, which runs as root. The test asserts a clean checkout, capped output and the scan result. It asserts nothing about the box: not the network, not the environment, not the user, not that containers are gone afterwards.
- `gitAuth` is never called in `packages/verifier`'s tests. The HTTPS branch of `stageCheckouts` (the credential in `GIT_CONFIG_VALUE_0`, the header check, the swallowed error) runs in no test. P1-02's report listed authenticated fetches as unverified, and that is still so.
- The fail-to-pass unit tests feed fixed reports to a mocked workspace. That is how VFR-03 stayed hidden: the Docker fixture is a test that imports an existing name and fails an assertion, the one shape that works.
- The fake GitHub accepts any request with or without a token, does not model `filter=latest` and has no list route for pull requests (the poller's tests write their own). A test that should notice a missing `Authorization` header has to assert `requests[i].authenticated` itself, and one does (`packages/github/test/client.test.ts:54`).

## Smaller observations

No tests for these. Each is one line of behaviour the lead may want to decide on.

- **The test report is written by the code under test.** A pull request can write any JUnit file it likes, so `fail_to_pass` is evidence about honest changes, not a control against a hostile author. One sentence in the README would set the expectation.
- **Input problems are reported as a broken gate.** A head `package.json` that is not JSON, a 1 MiB file (GHR-03), a symlink (VFR-06) and a non-UTF-8 file (VFR-05) all end as `error`, "Verifier operation failed". The workflow maintainer owns a `gate_error`, and the summary names neither the file nor the cause.
- **Runner faults are reported as the author's.** A `command` gate that exits 126 or 127, and a runner `setup` that times out, are `fail` (owned by the requester), though both come from the runner image.
- **Task prefixes remain in product defaults.** The local sandbox's directories are `sf-p0-06-local-*`, and the Docker adapter's fallback prefix is `sf-p0-06`. The lead already replaced the verifier's.
- **Installation tokens are not narrowed.** `appTokenProvider` asks for a token with every permission on every installed repository, and hands it to `git fetch`. The access-token request accepts `repositories` and `permissions`. Concurrent callers each mint their own.
- **A named check can come from anywhere.** `checks: [name]` in a gate accepts a check run from any App or a commit status with that name, as branch protection does without a pinned App.
- **One contents request per file.** `secret_scan` reads each changed file with its own request, in sequence. A 3,000-file pull request is 60% of an installation's hourly allowance. A mandatory `diff_limits` in the static tier stops it first.
- **No non-shadow gates gives `neutral`,** which branch protection counts as passing.
- **An advisory gate that is `inconclusive` makes the check `action_required`,** which does not satisfy a required check. The judge is advisory and can be inconclusive, so it can hold up a merge that §5.5 says it only informs.
- **gitleaks' default allowlist applies** (`useDefault = true`). I believe it leaves out lock files, `vendor/`, `node_modules/` and some binary types, but I did not test which.
- **Dynamic numbers take their type from their value,** so `p.ratio * 2.0` works for 0.75 and fails with "no such overload" for 1. The README says this and how to write around it. It remains a trap that `factory validate` cannot see.
- **`unify` and `intersect` type a field named `constructor` or `toString` as `dyn`** (they test with `in`, which sees inherited names), and `fromValue` drops a key named `__proto__`.
- **Windows:** `openBrowser` passes the URL through `cmd.exe /c start`. An `&` in a URL would be read by `cmd`. Check that before a URL with a query string goes through it.
- **The catalog boundary is not called by anything yet.** `reduceCatalog` returns the snapshot unchanged, with no signal, for any event it cannot restore. Every `run.status_changed` the verify pipeline writes (`verify_only`, `gates_satisfied`, `change_merged` and the rest) is outside its table, so it cannot follow a verify-only run today.

## What I checked and found sound

**Verifier**

- **What the box can reach.** In the real Docker box: `NetworkMode=none`, `Mounts=[]`, and an environment of the image's own variables plus `HOME` set to the workspace. Nothing from the host's environment, no Docker socket, no `.git`, no untracked files.
- **The credential.** The `Authorization` value exists only in the environment of the host's `git fetch`. It must be printable ASCII, so it cannot add a header. Every Git error is replaced by one fixed message. It is not in the sandbox spec, the sandbox environment, the evidence or any error I could produce.
- **The host-side checkout.** It accepts an HTTPS URL without user, password, query or fragment, or a local path, and nothing else (`ext::`, `file://`, `ssh://` and a leading dash are all refused or neutralised by `--`). Revisions must be full object IDs and must be commits. No tags, no submodules, no system or global Git configuration, no prompt. `export-ignore` and `export-subst` in the tree are overridden, so the archive is the tree.
- **Cleanup.** With Docker 29.9.3 I ran: a command that times out; an abort in the middle of a command; an abort while the container is still being created; a gate workspace that is never disposed, then the pass disposed; and a `command` gate that outlives its timeout through `runGatePass`. After each: no containers and no checkout directories. The one path that leaks is a killed process (VFR-07).
- **Paths.** `relativePath` refuses absolute paths, `..`, NUL and `.git`. Inside the box the file tool resolves every path and refuses one outside the workspace root. Extraction uses Python's `data` filter.
- **`secret_scan`.** The raw gitleaks report stays in the scan box, which has no checkout and runs no setup; only path and line come out. The exit code and the findings must agree, and a finding outside the scanned files is an error. A `.gitleaksignore` in the pull request is not used. The diff parser handles quoted paths, "no newline" markers and `diff --git` lines inside a hunk, and throws on a hunk that is cut short.
- **Report parsing.** A DOCTYPE is refused, so there are no entities to expand. Truncated XML throws. A Go report line that is not JSON makes the report malformed, which is an `error`.
- **`fail_to_pass` on the shape it supports.** A test that fails on base must pass on head under the same identity; a test that is skipped or missing on head fails the gate. The base exit code and the report must agree. Head must exit 0 with at least one pass. One rerun, in a fresh container, and a recovery is marked flaky.
- **Timeouts and cancellation.** A gate timeout is a `fail`. A cancellation is not recorded as a gate result: the engine returns an error, the pipeline returns `{ ok: false }`, and the poller leaves the head to be verified again.

**GitHub**

- **The client.** Every URL, including a `Link` header's next page, must be on the API's origin and under its base path. Redirects are errors. A read-only token provider refuses writes. A token that appears in an error message is redacted. One timeout covers the request and its rate-limit waits.
- **Reading a pull request.** It is read before and after the file list, and refused if anything in the artifact pointer changed. An incomplete or duplicated file list is refused. Files are read at exact SHAs.
- **The check run.** I checked the conclusion against §2.2 for every enforcement level and result: a mandatory `fail` or `error` is `failure`; an `inconclusive` result or a mandatory gate without a result is `action_required`; an advisory failure is `neutral`; a shadow gate changes nothing; a result for another artifact hash is `action_required`. The summary is cut on a character boundary. Annotations go in batches of 50 and resume from the count GitHub acknowledged. The engine caps findings at 100 per gate.
- **`required_checks` and `external_check`, apart from GHR-01 and GHR-02.** A red check fails. Success, neutral and skipped pass. A pinned App is honoured. Only the newest status per context counts. An incomplete check-run list is an error. No required checks, or an unprotected branch, is a `fail`.
- **Webhook signatures.** HMAC-SHA256 over the raw body, compared in constant time; a missing, malformed or wrong-length signature and an empty secret are refused. Nothing calls it yet.
- **App tokens.** One JWT implementation, `@agentrail/github-app`'s. A token is reused until a minute before it expires.

**Intake and the CLI wiring**

- **Each new head once.** A new head, a label added to a skipped pull request and a draft made ready are each verified once. A push during a running verification is verified after it, never at the same time as the same pull request. Concurrency is bounded. A re-run during a verification is refused.
- **Restart.** The cursor is written to a temporary file and renamed, mode 0600, and holds no token. An interrupted verification runs again. Each page's ETag is reused.
- **Resolutions.** A pull request missing from a listing is resolved only after its own detail says closed, so a page shifting during pagination does not close anything. The resolution is saved before it is appended and replayed with the same payload. The poller's fallback `artifactHash` equals the pipeline's for the same pull request (I compared them).
- **Rate limits.** Primary and secondary limits stop all requests on the connection, across restarts.
- **Identity.** The run id is `verifyRunIdFor(host, repo, number)` with the same host and lowercase rule as the pipeline.
- **`factory up --verify`** always uses Docker isolation. `--demo` with `--verify` is refused. Shutdown aborts the poller and waits for running verifications. `gitAuthFor` returns nothing for a URL whose origin is not the forge's. `factory github-app` prints the slug, host and installation id, never key material.

**CEL**

- **Static checks next to `dyn`.** An unknown field on a declared record and a mismatched operand on a declared field are still compile errors. A comprehension over a `dyn` value or a map is refused at compile time.
- **Limits.** The cost limit stops comprehensions, `matches` and `contains` over large values; the output limit stops a large result; a request over 256 KiB is refused before it reaches the engine. A pattern that would backtrack is harmless (RE2).
- **The binary.** I rebuilt `go/cel-wasm` with Go 1.24.1 using the flags in `build.sh`. The result is byte-identical to the tracked `cel.wasm.gz` (SHA-256 `967e1ca4…703e93`).

**Catalog boundary.** The property test's claims hold as written: every emitted event validates, an event folds only against the snapshot it was decided on, an agent actor is rejected, and a changed payload or actor does not fold.

**`bun run check`** passes at the repository root with the 20 skipped proofs in place (Vitest: 1,396 passed, 81 skipped; Bun: 1,400 pass, 82 skip).

## What I could not check

- **Anything against GitHub itself.** No calls were made. These rest on documented behaviour and need the live check: when Actions creates a check run for a job behind `needs:` (GHR-01); that a NUL byte or a `-diff` attribute gives zero additions and no patch in the file list (VFR-02); whether a pull request's `base.sha` follows the base branch or only changes on a retarget (INR-01's fix depends on it); the limits of the diff media type (I recall 20,000 lines and 300 files, after which `secret_scan` cannot map added lines); whether a compare by SHA and a contents read work for a fork's commits with an installation token; whether a mention in check output notifies anyone.
- **An authenticated HTTPS fetch.** No test server speaks Git over HTTPS, so the credential path of `stageCheckouts` ran nowhere.
- **Linux.** Everything ran on macOS arm64 with Docker Desktop 29.9.3. I did not run a fork bomb or a memory hog, and did not test Podman, Colima or cgroup v1.
- **GitHub Enterprise Server,** and Windows.
- **Long runs.** The poller ran for seconds, against one repository and a handful of pull requests. Real ETag behaviour across hourly token rotation is untested.
- **The Go side in isolation.** `go/cel-wasm` has no tests of its own, and I did not rerun the CEL conformance suite.
- **Outside the scope.** The pipeline, the gate engine, the judge, the ledger and the server were read only where the code under review meets them.

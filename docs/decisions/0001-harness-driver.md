# ADR-0001: Harness driver: Rivet Sandbox Agent or a thin exec driver

- **Status:** provisional. Accepted for Phase 1 only after the live checks below pass at the start of Phase 1. Phase 0 made no live agent runs.
- **Date:** 2026-11-24
- **Task:** P0-03 · **Author:** Claude Opus 5.5 (task agent)
- **Plan sections:** docs/architecture-plan.md §5.4 (harness drivers), §7.2 (T3 Code), §5.6 (credentials), §2.1 (Run, Stage)

## Question

Which in-box driver runs Claude Code and Codex for factory stages in Phase 1? The options are Rivet Sandbox Agent and a thin exec driver (`claude -p --output-format stream-json`, `codex exec --json`). And what contract must any driver meet?

## Options considered

| Option | For | Against |
| ------ | --- | ------- |
| **Thin exec driver** (built here, `packages/harness`) | No extra binary. We choose every flag and env var, which isolation (§5.4) and keys-outside-the-box (§5.6) need. Reads each vendor's full stream: init tool list, denials, reported cost, native exit codes. Small: about 300 lines per harness, plus fixtures | One driver per harness. No steering or queued turns. Interrupt goes by signal, and its fidelity against the real CLIs is unverified. An in-flight turn is lost if the coordinator dies |
| **Rivet Sandbox Agent** | Six harnesses behind one HTTP API. Event offset replay. A live permission callback. Apache-2.0 | Young: 0.5.7, about 1.7k stars, already moved repos, README and docs disagree on SDK signatures. Sessions are in memory only. Its documented credential pattern puts raw keys in the box. Normalizing to ACP-style updates may drop detail we use (unconfirmed). An extra binary in every image |
| **Adapted T3 Code adapters** | Highest fidelity: steering, fork, rollback | Effect 4. 15k and 9k lines tied to about 40 server internals. Size L (§7.2) |

The full comparison is in [spikes/harness-driver/rivet-vs-exec.md](../../spikes/harness-driver/rivet-vs-exec.md).

## Evidence

Everything below ran on darwin-arm64 with Bun 1.2.15 and Node 24.22.3. No live agent and no keys.

**The contract** (`packages/harness`):
- `HarnessDriver` (`capabilities`, `start`, `resume`) and `HarnessSession` (`sendTurn`, `interrupt`, `usage`, `exportSession`, `close`), shaped after T3's `ProviderAdapterV2` in plain TypeScript.
- A capability matrix adapted from T3's `OrchestrationV2ProviderCapabilities`.
- Normalized events: `turn.started`, `session.started`, `message.delta`/`message.completed`, `tool.started`/`tool.completed`, `command.executed`, `file.changed`, `plan.updated`, `question.asked`, `permission.requested`, `usage`, `error`, `turn.completed`.
- The ordering rules are written down in `src/events.ts` and checked by `checkEventInvariants`.

**Fixtures.** 17 scenarios, 20 turns, listed in `packages/harness/fixtures/manifest.json` with provenance.
- 8 Claude scenarios are **recorded**: T3 Code's Claude Agent SDK transcripts at f9b19a7, made with Claude Code 2.1.111–2.1.326 and split per turn.
- 3 Claude scenarios and all 6 Codex scenarios are **from docs**.
- Every turn maps to its expected status, final text and error code, with zero unknown or malformed lines. Each turn's full event list is pinned in a reviewed golden file.

**Tests.** `bun run check` passes: lint, typecheck, and 91 tests on Node via Vitest and again on Bun via `bun test`. 89 of the tests are this package's.

**Conformance.** The exported suite (`@agentrail/harness/testkit`, `runHarnessConformance`) has 15 checks:
- capabilities
- simple turn: order, result, usage and cost semantics
- tool ordering with derived file and command facts
- determinism
- follow-up on the same session
- resume from a JSON-round-tripped bundle into a new session, with usage carried over
- foreign-bundle rejection
- interrupt within 5 s
- interrupt when the harness ignores SIGINT and SIGTERM
- no queuing
- close
- crash, malformed output, stall, and a harness-reported failure

The suite passes for `claude-code-exec` and `codex-exec`. Both drive the fake harness as real child processes, on both runtimes.

**Spike** (`spikes/harness-driver/run.ts`, results in `spikes/harness-driver/results/`):

Ranges are over three runs of each:

| | Bun | Node 24 |
|---|---|---|
| Fixture turns end to end through processes | 20/20 | 20/20 |
| Interrupt to `turn.completed`, SIGINT honoured (p95, n=20 per harness) | ≤ 3 ms | ≤ 5 ms |
| Same, signals ignored, default 1 s grace (p95, n=5 per harness) | 2003–2006 ms | 2005–2009 ms |
| Turn overhead with the fake harness (p50) | 24 ms | 59–61 ms |

**Credentials (§5.6).** The driver refuses a session env holding a raw key (`secret_in_env`; the error names the variable, never its value). The harness gets `ANTHROPIC_BASE_URL` or a Codex `model_providers.factory` pointing at a proxy, plus the placeholder key `factory-proxy-placeholder`. `spikes/harness-driver/model-proxy.ts --self-test` passes on both runtimes. It checks three things: the upstream receives the real key, not the placeholder; SSE passes through; and a box presenting any other key is refused.

**Rivet.** Paper only. Nothing was installed or run.

Reproduce:

```sh
source ~/.nvm/nvm.sh && nvm use && bun install
bun run check
cd spikes/harness-driver && bun run.ts && node run.ts && node model-proxy.ts --self-test
```

## Decision

**GO WITH CONDITIONS (provisional): the thin exec driver** for Claude Code and Codex in Phase 1, behind `HarnessDriver`.
- **The contract is the gate:** the capability matrix, normalized events, permission policy, `ProcessRunner` seam and conformance suite are what Phase 1 keeps.
- **Rivet is not rejected.** It is deferred until we need a third harness or HTTP control of remote boxes. Then a `RivetDriver` must pass the same conformance suite, with explicit approval to run Rivet's binary.
- **Permission policy:** a factory run never blocks on a permission prompt. Policy is fixed at spawn and enforced natively by the harness:
  - Claude: `--permission-mode dontAsk --allowedTools …`, or `bypassPermissions` when the sandbox is the boundary.
  - Codex: `approval_policy="never"` with `--sandbox workspace-write`, or `danger-full-access`.
  - Denials become `permission.requested` events.
  - `onDenied: "fail-turn"` lets a stage treat any denial as a failure.

The condition is that the live checks below pass at the start of Phase 1. If any fail, the fallbacks are:
- **Claude:** a long-lived `claude -p --input-format stream-json` process with an interrupt control request.
- **Codex:** `codex app-server` over JSON-RPC, using T3's generated client (§7.2).

Either fallback still sits behind the same `HarnessDriver` and must pass the same suite.

### Live checks for the start of Phase 1

Script: `spikes/harness-driver/live-check.ts`. It refuses to run unless `FACTORY_ALLOW_LIVE_AGENT_RUNS=1`.

Setup, on the host, outside any sandbox:

```sh
cd spikes/harness-driver
ANTHROPIC_API_KEY=… node model-proxy.ts --upstream https://api.anthropic.com --header x-api-key &
OPENAI_API_KEY=…   node model-proxy.ts --port 55502 --upstream https://api.openai.com --header authorization --key-env OPENAI_API_KEY &
FACTORY_ALLOW_LIVE_AGENT_RUNS=1 bun live-check.ts
```

Pass criteria, for each harness (it is a pass only if every line passes):

| Check | Pass criterion |
| --- | --- |
| L1 simple turn | `status=completed`; event invariants hold; `session.started.sessionId` equals the result's; `outputTokens > 0`; cost `reported` for Claude, not `reported` for Codex; 0 unknown and 0 malformed lines |
| L2 resume | After `exportSession` → `resume` in a new session: `completed`; same native session id; the answer contains the word given in turn 1 ("heliotrope"); for Claude, the bundle's `stateFiles` exist under the run's `CLAUDE_CONFIG_DIR`. Record whether `session.started` is printed again on resume |
| L3 interrupt mid-tool | Interrupt once a `command` tool has started (`sleep 60`): `turn.completed` interrupted in under 5 s; exit not `abandoned`; a follow-up turn on the same session completes |
| L4 never blocks | A write outside the allowlist: the turn completes in under 180 s, the file does not exist, and denials, if any, appear as `permission.requested` |
| L5 stdin prompt | A prompt starting with `--help` completes as a normal turn |
| L6 isolation hand-off | The `system/init` tool and MCP lists contain only the profile's (P0-04 builds the full canary matrix; this check only records the list) |

Every raw stream is saved under `results/live/`. If it passes, it becomes a "recorded" fixture in `packages/harness/fixtures`, and the golden files are regenerated and reviewed.

## Consequences

- `packages/harness` is the contract Phase 1 builds on. A new harness means a protocol and a mapper, recorded fixtures, and a green conformance run.
- P0-06's `Sandbox` must satisfy `ProcessRunner`. The exec channel must pass the complete env (nothing inherited), stdin, streamed stdout and stderr, an exit promise, and signal delivery to the agent process. Signal delivery is what makes interrupt work.
- Resume in a fresh box (§5.4, questions mid-run) depends on the sandbox layer copying `ResumeBundle.stateFiles` out of and into the run-owned config dir.
- §5.4 of the architecture plan should name the exec driver as the Phase 1 driver and point to this ADR. The plan's Rivet figure of "about 255k npm downloads a month" could not be re-checked and should be marked unverified.
- Codex cost is an estimate from a price table we maintain, or `unknown`. Budgets (§2.4) must treat `unknown` as "can't prove under budget".

## Not verified

- **No live CLI run of any kind.** Every flag in `src/protocols.ts` comes from docs:
  - `--include-partial-messages`, `dontAsk`, `--setting-sources user`
  - stdin prompts for `claude -p` and `codex exec -`
  - `codex exec --json … resume <id> -` argument order
  - `-c approval_policy="never"` and the `model_providers.factory.*` overrides
  - `OPENAI_API_KEY` as the provider's `env_key`

  Live checks L1–L5 exist to test them.
- **How the real CLIs behave on SIGINT:** the exit code, whether a `result` line is printed, whether child processes die. Codex documents nothing here. Claude documents only SIGTERM → exit 143.
- **Whether a per-turn `claude -p --resume` process prints `system/init` again.** The recorded multi-turn fixture came from one streaming SDK session. Also unverified: whether `codex exec resume` prints `thread.started` with the same id.
- **The Claude state-file path** (`projects/<cwd with non-alphanumerics as ->/<id>.jsonl`) and the Codex rollout path.
- **Whether `dontAsk` produces the same denial stream as the recorded fixture.** That fixture was recorded with mode `default` and a host callback.
- **The Codex fixtures are all hand-written.** T3's Codex recordings use the app-server protocol, not `exec --json`.
- **Every Rivet claim is paper-only:** event fidelity, interrupt, credentials, how it launches agents. Its npm downloads could not be fetched (HTTP 403).
- **Anything that would change the decision:** the CLIs ignoring SIGINT or corrupting the session on interrupt; resume that doesn't keep context; or Rivet showing native cost, init lists and denials while passing the conformance suite unchanged.

## Open questions

1. **Background tasks.** Claude's `task_started`/`task_notification` and `claude -p` lingering after `result` are not modeled. The driver ends the turn at `result` and stops a lingering process after 2 s. Is that right for stages that start background work?
2. **Denial status on the tool.** Claude reports denials in `result.permission_denials`, after the tool's `tool_result` (`is_error`). So `tool.completed` says `error`, and the later `permission.requested` record links to it by id. Should the tracker rewrite the earlier status, at the cost of holding events back?
3. **`--bare`.** The docs recommend it for scripted calls. Does it still honour `--mcp-config` and `--plugin-dir`? If so, it may be a simpler isolation baseline than `--setting-sources user` (P0-04).
4. **Codex has no tool allowlist.** `allowlist` mode keeps Codex's own sandbox (`workspace-write`, no network), and the MCP tool set is bounded by the generated `config.toml` in `CODEX_HOME`. Is that enough for read-only stages, or should those use `--sandbox read-only`?
5. **Codex cost.** Who owns the price table, and how is it versioned with the models?
6. **The `ask` tool name** is assumed to be `mcp__factory__ask` for both harnesses. P0-08 and the factory MCP define the real name.
7. **`ProcessRunner` vs P0-06's `Sandbox.exec`.** If their exec returns buffered output only, the exec driver can't stream and the join needs a streaming exec.
8. **Which recorded fixtures to keep.** T3's fixtures are MIT data with the copyright notice kept in `fixtures/claude/LICENSE.t3code`. Phase 1 live recordings should replace them where they overlap.

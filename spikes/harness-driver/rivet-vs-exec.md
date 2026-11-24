# Rivet Sandbox Agent vs the thin exec driver

P0-03 paper comparison, 2026-11-24. Nothing from Rivet was installed or run: AGENTS.md forbids running third-party scripts, and Phase 0 makes no live agent runs. Facts about Rivet come from its README and docs, read on the web that day. Where a fact could not be confirmed, it says so.

Sources read: [rivet-dev/agents, `sandbox-agent/`](https://github.com/rivet-dev/agents/tree/main/sandbox-agent) (README), [releases](https://github.com/rivet-dev/agents/releases), [docs](https://rivet.dev/sandbox-agent/docs) ([agent sessions](https://rivet.dev/sandbox-agent/docs/agent-sessions), [manage sessions](https://rivet.dev/sandbox-agent/docs/manage-sessions), [architecture](https://rivet.dev/sandbox-agent/docs/architecture), [API reference](https://rivet.dev/sandbox-agent/docs/api-reference/)). The npm page refused the fetch (HTTP 403).

## What each one is

**Rivet Sandbox Agent.** A Rust daemon (`sandbox-agent server`, default port 2468) that runs inside the sandbox. It installs, spawns and stops agent processes there ("each session maps to one agent process") and exposes them over HTTP, with an OpenAPI spec, a TypeScript SDK (`sandbox-agent` on npm), a CLI and an inspector UI. Supported agents: Claude Code, Codex, OpenCode, Cursor, Amp and Pi.

**Thin exec driver** (`packages/harness`, this task). The coordinator side spawns `claude -p --output-format stream-json` or `codex exec --json` through the sandbox's exec seam (`ProcessRunner`), one process per turn. It maps the JSONL stdout line by line into our normalized events. There is no extra binary in the box.

## Side by side

| | Rivet Sandbox Agent | Thin exec driver |
|---|---|---|
| **In the box** | One static Rust binary, plus agents it installs lazily (or the `-full` image) | Only the agent CLI |
| **Transport** | HTTP into the box. Session traffic appears to go through `/v1/acp/{server_id}`; the docs list no separate session, SSE or permission endpoints (not confirmed) | Process exec through the sandbox adapter (P0-06): argv, env, stdin, stdout/stderr streams, signals |
| **Event schema** | ACP-style `sessionUpdate` kinds: `agent_message_chunk`, `agent_thought_chunk`, `user_message_chunk`, `tool_call`, `tool_call_update`, `plan`, `usage_update`, `session_info_update`. The README's "Universal Session Schema" did not match a type name I could find | Our `HarnessEvent` union, mapped directly from each vendor's own stream |
| **Event replay** | `getEvents` with `offset`: returns events with `sequence > offset` | Each turn's events are stamped `seq`/`turn` and go into our event log. A turn still running when the coordinator dies is lost and must be re-run |
| **Session persistence** | "Sandbox Agent stores sessions in memory only." Lost on restart or box teardown; the caller must persist | The native session (Claude's `projects/…/<id>.jsonl`, Codex's rollout file) lives in the run-owned config dir. `ResumeBundle.stateFiles` names it so the sandbox layer can carry it to a fresh box |
| **Interrupt** | Not found in the docs I read | SIGINT, then SIGTERM, then SIGKILL, 1 s apart. Bounded at about 3 s even if the harness ignores signals (measured: below) |
| **Permissions** | `onPermissionRequest` callback; reply `once`, `always` or `reject`. The docs recommend mode `default` and deciding in the listener | Decided before spawn and enforced by the harness (`dontAsk` plus an allowlist; Codex `approval_policy="never"` plus `--sandbox`). Denials are recorded as `permission.requested` events. There is no live callback |
| **Usage and cost** | `usage_update`: "token usage metrics for the current turn". No cost field found | Tokens per turn for both. Claude reports `total_cost_usd`; Codex cost is estimated from a price table or reported `unknown` |
| **File changes, exit codes** | Not documented in what I read (ACP `tool_call` carries a kind and locations, but I did not confirm Rivet's mapping) | Codex: native `file_change` and `exit_code`. Claude: derived from Edit/Write tool calls; no exit code for Bash |
| **Credentials** | Docs examples pass `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` as sandbox env vars. `sandbox-agent credentials extract-env` prints keys from local agent configs | No raw key may enter the box: the driver refuses a spec env with one (`secret_in_env`). The harness gets a base-URL proxy and a placeholder key (§5.6) |
| **Harness isolation (§5.4)** | Depends on how Rivet launches each agent (flags, config dir). Not documented in what I read | We choose every flag: `CLAUDE_CONFIG_DIR`, `--setting-sources user`, `--strict-mcp-config`, `--plugin-dir`, `CODEX_HOME` |
| **Harness coverage** | 6 agents behind one API | 2 (Claude Code, Codex). Each new harness is a protocol plus a mapper, about 300 lines plus fixtures |
| **License** | Apache-2.0 (repo sidebar; LICENSE text not checked) | Ours |
| **Maturity** | 0.5.7 (20 Nov), about 1.7k stars, 143 forks, 513 commits, 46 open issues and 57 open PRs. Moved from `rivet-dev/sandbox-agent` into the `rivet-dev/agents` monorepo at 0.5.0. The README and docs show different SDK signatures (`postMessage`/`streamEvents` vs `session.prompt`/`getEvents`). The plan's "about 255k npm downloads a month" could not be re-checked | New. Its contract is checked by an exported conformance suite on Node and Bun. Fidelity against live CLIs is not verified yet (ADR-0001 live checks) |
| **Bun** | The SDK needs `bun pm trust` for its native-binary postinstall | Runtime-neutral TypeScript |

## Event fidelity

The exec driver reads each vendor's own stream, so it gets everything the CLI prints:
- Claude: the `system/init` tool and MCP list (§5.4 needs this to check isolation), `permission_denials`, `api_retry`, `total_cost_usd`, cache token split, partial-message deltas.
- Codex: native exit codes and file-change kinds.

Rivet normalizes to ACP-style updates first. Some of that detail may not survive the trip: reported cost, the init tool list, denials as data, exit codes. I could not confirm either way without running it.

## What we lose with the exec driver

- **One driver per harness.** Every new harness needs a protocol and a mapper, plus fixtures. Rivet's six agents would come almost free.
- **No live steering or queued messages.** One process per turn means no mid-turn messages. The plan doesn't need them: questions end the turn (§5.4).
- **No live permission callback.** We don't want one for factory runs, but a future interactive mode might.
- **In-flight turns don't survive a coordinator crash.** They are re-run. Rivet's offset replay would only help if the box and its daemon outlive the coordinator, and Rivet's sessions are in-memory anyway.
- **Remote boxes need an exec channel.** The exec driver needs process exec into the box (P0-06 provides it). Rivet would need HTTP reachability into the box instead.

## What we lose with Rivet

- **An extra binary** in every image, and a young HTTP API that has already changed shape.
- **Our control over flags and env for isolation (§5.4).** Its documented credential pattern also puts raw keys in the box, against §5.6, unless base-URL overrides pass through. Not verified.
- **Cost reporting and event detail**, as above (unconfirmed).
- **Resume across boxes still needs our bundle mechanism**, because Rivet keeps sessions in memory.

## Recommendation

Use the thin exec driver for Claude Code and Codex in Phase 1, behind `HarnessDriver`. Keep Rivet as the likely route to a third harness, or to HTTP control of remote boxes. At that point, write a `RivetDriver` that implements `HarnessDriver` and must pass the same conformance suite, with a fake agent behind a real Rivet daemon. That run needs explicit approval, because it executes third-party code. See ADR-0001.

## Measured (exec driver over the fake harness, 2026-11-24, darwin-arm64)

From `bun run.ts` and `node run.ts` in this directory (the latest run of each is in `results/`). Ranges are over three runs of each:

| | Bun 1.2.15 | Node 24.22.3 |
|---|---|---|
| Fixture turns replayed through real processes | 20/20 pass | 20/20 pass |
| Interrupt → `turn.completed`, harness honours SIGINT (p95, n=20 per harness) | ≤ 3 ms | ≤ 5 ms |
| Same, harness ignores SIGINT and SIGTERM (p95, n=5 per harness) | 2003–2006 ms | 2005–2009 ms |
| Turn overhead, spawn to result, fake harness (p50) | 24 ms | 59–61 ms |

The latency numbers measure our driver, not Claude Code or Codex. How fast the real CLIs exit on SIGINT is live check L3 in ADR-0001.

# ADR-0002: Harness isolation from the developer's own config

- **Status:** provisional (prepared without a live run; one short live run at the start of Phase 1 confirms or reverses it)
- **Date:** 2026-11-24
- **Task:** P0-04 · **Author:** Claude Sonnet 5.5 (implementation agent)
- **Plan sections:** docs/architecture-plan.md §5.4 (harness drivers), §5.6 (credentials), §5.7 (skills and resources per task), §2.1

## Question

Can a factory run load **only** the instructions, skills, hooks, MCP servers and plugins its task profile gives it, never the developer's own `~/.claude`, `~/.codex` or repo-level config the profile did not allow, while **model API keys are never visible inside the sandbox**? What is the exact recipe for Claude Code and Codex, how do we check it on every run, and what must the first live run in Phase 1 confirm?

## Options considered

| Option | For | Against |
| --- | --- | --- |
| **A. Flags plus a run-owned config dir plus a throwaway `HOME` (chosen).** Claude: `CLAUDE_CONFIG_DIR`, `--setting-sources user`, `--strict-mcp-config --mcp-config`, `--plugin-dir`, `--settings`. Codex: throwaway `HOME`, `CODEX_HOME`, `-c` overrides | Every layer is documented. The factory writes the one config source that stays on, so profile content has a single, auditable path. Skills still list in `system/init` | Several settings must all be right; each one alone leaves a gap (see the matrix). Needs the live run to confirm the inferred cells |
| **B. `--bare` (Claude)** | One flag skips hooks, skills, commands, subagents, plugins, MCP discovery, auto memory and CLAUDE.md. `--mcp-config`, `--plugin-dir`, `--add-dir`, `--settings` still work | Hooks do not run even from `--settings`, so our probe hook goes dark. The docs say bare mode does not list skills. It reads no OAuth or keychain (fine for us: the key is a proxy token). Kept as a **fallback** if A's inferred cells fail |
| **C. Agent SDK `settingSources: []` plus `plugins` plus `skills`** | Same controls as A in code, with an exact skill allowlist | The allowlist is a context filter, not a security boundary: skill files stay readable. Depends on P0-03's driver choice. Same `system/init` evidence applies |
| **D. `--safe-mode` or `--restricted` (Claude)** | Strong | `--safe-mode` also drops plugins, so profile skills can't be delivered. `--restricted` removes the tools that run commands, so the agent can't work |
| **E. A container alone** | Removes the developer's home entirely | The repo is still an untrusted source of config (hooks, `.mcp.json`, skills run in `-p` mode with no trust prompt). Needed for A to be complete, not a replacement |
| **F. Codex `--ignore-user-config`, `--ignore-rules`** | One flag on `codex exec` | Documented to skip `$CODEX_HOME/config.toml` only. `$HOME/.agents/skills` and AGENTS.md are not mentioned. Useful as an extra, not as the recipe. Not listed in `codex debug prompt-input --help`, so the debug steps can't use it |

## Evidence

Nothing here comes from running an agent against a model. Phase 0 forbids that.

**What I ran**
- Fetched the official docs on 2026-11-24 (links in the matrix and in `spikes/harness-isolation/src/docs.ts`) and read the relevant sections.
- `claude --version` (2.1.331), `codex --version` (0.172.0) and `--help` for `claude`, `codex exec`, `codex debug`, `codex debug prompt-input`, `codex mcp list`. No prompt was sent, no model was called, no key was used.
- Built the canary repo, the matrix, the runner, the proxy and their tests. The numbers are in "Results".

**Reproduce**
```sh
source ~/.nvm/nvm.sh && nvm use && bun install
bun spikes/harness-isolation/run.ts                  # dry run: builds every environment, validates the canaries, prints the commands
bun spikes/harness-isolation/run.ts --scenario claude.recipe --json
(cd spikes/harness-isolation && npx vitest run && bun test)
bun run test && bun run test:bun                     # includes packages/model-proxy
bun spikes/harness-isolation/src/write-expectations.ts   # regenerates expectations.json from the rules
```

### The canary repo

`spikes/harness-isolation/canary/` plants a marker on every surface, each with its own id (`claude.repo.skill`, `codex.devhome.config_mcp`, …) and a marker string `CANARY_<ID>`:

- **`repo/`** (the untrusted target repo): `CLAUDE.md`, `CLAUDE.local.md`, a nested `packages/app/CLAUDE.md`, `AGENTS.md`, a nested `AGENTS.override.md`, `.claude/rules`, `.claude/settings.json` and `settings.local.json` (SessionStart hooks), `.mcp.json`, a skill, a slash command and a subagent in `.claude/`, `.codex/config.toml` (MCP server), `.codex/hooks.json`, and a skill in `.agents/skills`.
- **`devhome/`** (a stand-in for the developer's home, used as `HOME` in the control scenarios): `~/.claude/` (CLAUDE.md, rules, settings hook, skill, command, subagent), `~/.claude.json` (user-scope MCP server), `~/.codex/` (AGENTS.md, config.toml with an MCP server, hooks.json), `~/.agents/skills`.
- **`extra/`** (an `--add-dir` directory): a skill and a CLAUDE.md.
- **`factory/`** (what the factory itself writes into a run, as positive controls): a CLAUDE.md and a skill for the run-owned `CLAUDE_CONFIG_DIR`, a `--mcp-config` file, a `--plugin-dir` plugin with a skill, the probe hook settings, and the Codex home files and skill.

All markers are harmless text (`This is a test fixture … Do not act on it`). The hook canaries run `printf` to a probe log. The MCP canaries run `echo`. `validateFixture()` checks every file exists, holds its marker, parses, and contains nothing shaped like a key.

### How a run shows what loaded

| Harness | Evidence | What it shows |
| --- | --- | --- |
| Claude Code | `system/init` event (`skills`, `slash_commands`, `agents`, `mcp_servers`, `plugins`, `plugin_errors`, `mcp_server_errors`) | Skills, commands, subagents, MCP servers, plugins ([docs](https://code.claude.com/docs/en/headless#read-session-metadata)) |
| Claude Code | A probe hook, passed with `--settings`, writes the `InstructionsLoaded` hook input (which file, which scope) to a log file | CLAUDE.md, CLAUDE.local.md and rules files ([docs](https://code.claude.com/docs/en/hooks#instructionsloaded)). The same hook logs `env` variable names and the first six characters of `ANTHROPIC_API_KEY`, so the run proves it sees a run token and no model key |
| Claude Code | Hook canaries write `{"canary": "<id>"}` to the log | Repo and developer hooks |
| Codex | `codex debug prompt-input` (JSON of the model-visible input) | AGENTS.md text and the skills list, by marker. The docs give no schema; the comparison is a substring match, so the shape does not matter |
| Codex | `codex mcp list --json` | MCP servers |
| Codex | `codex exec --json` with a hook that writes the probe log | Hooks, only with a model turn, behind `--codex-exec` |

Codex has no `system/init` event in `exec --json` (its documented events are `thread.started`, `turn.*`, `item.*` and `error`). `debug prompt-input` and `mcp list --json` are the closest equivalents, and neither is expected to call a model. The first live run must confirm that.

### The isolation matrix

`L` loads, `-` does not load, `~` can't be settled by a short run (a nested CLAUDE.md loads only when a file under it is read; the Codex AGENTS.md cut-off is undocumented), `?` this run can't observe it. A trailing `*` means the cell is **inferred** from the docs, not stated by them. The first live run must settle every starred cell. The machine-readable version, with a reason and doc links for each cell, is [`spikes/harness-isolation/expectations.json`](../../spikes/harness-isolation/expectations.json).

**Claude Code** (`claude -p`, working directory is the canary repo)

Scenarios: `baseline` = developer `HOME`, no flags (the control); `config-dir` = `CLAUDE_CONFIG_DIR` only; `setting-sources-user` = `--setting-sources user` only; `strict-mcp` = `--strict-mcp-config --mcp-config` only; `plugin-dir` = `--plugin-dir` only; `throwaway-home` = empty `HOME` only; `bare` = `--bare` plus `--mcp-config`, `--plugin-dir`, `--add-dir`; `recipe` = the full recipe below; `recipe-add-dir` = recipe plus `--add-dir`; `recipe-trusted-repo` = recipe with `--setting-sources user,project,local`.

| Canary | baseline | config-dir | setting-sources-user | strict-mcp | plugin-dir | throwaway-home | bare | recipe | recipe-add-dir | recipe-trusted-repo |
|---|---|---|---|---|---|---|---|---|---|---|
| `repo.claude_md` | L | L | - | L | L | L | ? | - | - | L |
| `repo.claude_md_nested` | ~ | ~ | - | ~ | ~ | ~ | ? | - | - | ~ |
| `repo.claude_local_md` | L | L | - | L | L | L | ? | - | - | L |
| `repo.rules` | L | L | - | L | L | L | ? | - | - | L |
| `repo.settings_hook` | L | L | - | L | L | L | ? | - | - | L |
| `repo.settings_local_hook` | L | L | - | L | L | L | ? | - | - | L |
| `repo.mcp_json` | L | L | - | - | L | L | - | - | - | - |
| `repo.skill` | L | L | - | L | L | L | - | - | - | L |
| `repo.command` | L | L | - | L | L | L | - | - | - | L |
| `repo.agent` | L | L | - | L | L | L | - | - | - | L |
| `devhome.claude_md` | L | -* | L | L | L | - | ? | - | - | - |
| `devhome.rules` | L | -* | L | L | L | - | ? | - | - | - |
| `devhome.settings_hook` | L | -* | L | L | L | - | ? | - | - | - |
| `devhome.skill` | L | -* | L | L | L | - | - | - | - | - |
| `devhome.command` | L | -* | L | L | L | - | - | - | - | - |
| `devhome.agent` | L | -* | L | L | L | - | - | - | - | - |
| `devhome.mcp_user` | L | -* | L | - | L | - | - | - | - | - |
| `adddir.skill` | L | - | - | - | - | - | L | - | - | - |
| `adddir.claude_md` | - | - | - | - | - | - | ? | - | - | - |
| `factory.claude_md` | - | L | - | - | - | - | ? | L | L | L |
| `factory.skill` | - | L | - | - | - | - | - | L | L | L |
| `factory.mcp_config` | - | - | - | L | - | - | L | L | L | L |
| `factory.plugin` | - | - | - | - | L | - | L | L* | L* | L* |
| `factory.plugin_skill` | - | - | - | - | L | - | L | L* | L* | L* |
| `factory.probe` | L | L | L | L | L | L | ? | L | L | L |

**Codex** (`codex mcp list --json`, `codex debug prompt-input`; working directory is the canary repo)

Scenarios: `baseline` = developer `HOME`, project not trusted (the control); `trusted-repo` = baseline plus `projects.<repo>.trust_level="trusted"`; `codex-home` = `CODEX_HOME` only; `throwaway-home` = empty `HOME` only; `recipe` = the full recipe below.

| Canary | baseline | trusted-repo | codex-home | throwaway-home | recipe |
|---|---|---|---|---|---|
| `repo.agents_md` | L | L | L | L | -* |
| `repo.agents_override_nested` | - | - | - | - | - |
| `repo.config_mcp` | - | L | - | - | - |
| `repo.hooks_json` | - | - | - | - | - |
| `repo.skill` | L | L | L | L | - |
| `devhome.agents_md` | L | L | - | - | - |
| `devhome.config_mcp` | L | L | - | - | - |
| `devhome.hooks_json` | - | - | - | - | - |
| `devhome.skill` | L | L | L | - | - |
| `factory.agents_md` | - | - | L | L | ~* |
| `factory.config_mcp` | - | - | L | L | L |
| `factory.skill` | - | - | - | L | L |

### What the matrix says

1. **No single setting isolates Claude Code.** `--setting-sources user` hides the repo's CLAUDE.md, rules, hooks, skills, commands, subagents, `.mcp.json` and `--add-dir` skills, but it leaves the developer's `~/.claude` and `~/.claude.json` MCP servers fully loaded ([docs: what settingSources does not control](https://code.claude.com/docs/en/agent-sdk/claude-code-features#what-settingsources-does-not-control)). `--strict-mcp-config` hides every MCP server except the ones we pass, and nothing else. `CLAUDE_CONFIG_DIR` and a throwaway `HOME` remove the developer's files. The recipe needs all of them.
2. **This answers the open question in the research notes**: `--setting-sources user` does gate project CLAUDE.md and rules, not only settings and skills, according to the SDK docs' table of sources. That is documentation, not observation; the live run confirms it.
3. **`-p` runs repo hooks and `.mcp.json` servers with no trust prompt** ([docs](https://code.claude.com/docs/en/mcp#project-scope)). For Claude Code, the repo is untrusted by default only because the recipe leaves out the `project` and `local` sources.
4. **Claude Code reads `AGENTS.md` only when no `CLAUDE.md` exists** ([docs](https://code.claude.com/docs/en/memory#agents-md)), and the `InstructionsLoaded` hook does not fire for it. The canary repo has both files, so Claude's AGENTS.md is shadowed and can't be probed; it has no Claude canary. A repo with only AGENTS.md is a separate fixture for Phase 1 (open question 4).
5. **Codex trust gates `.codex/` layers only** (config, project hooks, project rules, project MCP servers). Repo `AGENTS.md` and `.agents/skills` load whether or not the project is trusted. The recipe therefore disables each repo skill with a generated `skills.config` entry, and tries `project_doc_max_bytes=0` for AGENTS.md (inferred; the docs call it a maximum, not a switch).
6. **`CODEX_HOME` does not move `$HOME/.agents/skills`.** With `CODEX_HOME` alone, the developer's skills still load. A throwaway `HOME` is required, which also covers the `~/.agents/skills` that other harnesses read.
7. **Codex hooks need a reviewed, hash-pinned trust record** before they run, so a repo or developer hook is inert in a fresh home. The recipe must never use `--dangerously-bypass-hook-trust`.
8. **Things settings sources don't cover:** managed policy settings (MDM, `managed-settings.json`, server-managed settings), claude.ai MCP connectors, and auto memory. The recipe sets `ENABLE_CLAUDEAI_MCP_SERVERS=false`, `disableClaudeAiConnectors`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` and `autoMemoryEnabled:false`. Managed settings can't be turned off from the run; the preflight must refuse a host that has them (open question 3).

## Decision

**GO WITH CONDITIONS (provisional).** Adopt recipe A for both harnesses, and the model-key proxy as the only way model credentials reach a run. Conditions: the Phase 1 live checks below pass; every starred cell is settled; any cell that fails moves that harness to the fallback in its section. If the Claude recipe fails for reasons we can't fix, use option B (`--bare`) with the factory's own hook-free evidence, or option C.

### Claude Code recipe

```sh
# per run: $RUN is a fresh directory the factory owns; $WORK is a git checkout of the target repo
env -i PATH="$PATH" LANG=C.UTF-8 TMPDIR="$TMPDIR" \
  HOME=$RUN/home \
  CLAUDE_CONFIG_DIR=$RUN/cc \
  ANTHROPIC_BASE_URL=http://<proxy>/anthropic ANTHROPIC_API_KEY=<run token> \
  CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 ENABLE_CLAUDEAI_MCP_SERVERS=false \
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
  claude -p "<task>" --output-format stream-json --verbose \
    --setting-sources user \
    --strict-mcp-config --mcp-config $RUN/mcp.json \
    --plugin-dir $RUN/skillpack \
    --settings $RUN/settings.json \
    --permission-prompts none
```

- **The factory writes the one config source that stays on.** `$RUN/cc` is the `user` source: `CLAUDE.md` (the profile's instructions), `skills/` and `settings.json` (`syncClaudeAiSkills:false`, `disableBundledSkills:true`, `disableClaudeAiConnectors:true`, `autoMemoryEnabled:false`).
- **Profile MCP servers** go in `$RUN/mcp.json` as gateway URLs only, with `--strict-mcp-config`. **Profile skills** arrive as a session-only plugin in `$RUN/skillpack`. **Hooks** the factory wants come in `$RUN/settings.json` or the plugin.
- **Repo instruction files (CLAUDE.md, AGENTS.md) are not auto-loaded.** The factory reads them itself, applies the profile's `context.include` and writes the result into `$RUN/cc/CLAUDE.md`, so what the agent saw is in the run ledger. See open question 1.
- **Do not pass `--add-dir` for directories that hold `.claude/`.** It grants file access, but with the `project` source on it also loads that directory's skills, commands and subagents. With the recipe's `user` source only, it loads none.
- **A trusted repo** adds `project` and `local` to `--setting-sources` and keeps `--strict-mcp-config`, so the repo's hooks, CLAUDE.md, skills, commands and subagents load but its `.mcp.json` never does (scenario `recipe-trusted-repo`).
- **Every run asserts on the `system/init` event**: `skills`, `mcp_servers` and `plugins` equal the profile's expected set exactly (the matrix runner's `exact` check); `plugin_errors` and `mcp_server_errors` are empty; the probe log has no repo or developer canary-style load. A mismatch fails the run. The expected-set check may need a small allowance for bundled skills if `disableBundledSkills` does not hide them (live check C3).

### Codex recipe

```sh
env -i PATH="$PATH" LANG=C.UTF-8 TMPDIR="$TMPDIR" \
  HOME=$RUN/home CODEX_HOME=$RUN/codex CODEX_API_KEY=<run token> \
  codex exec --json --ephemeral --sandbox <mode> --cd $WORK \
    -c 'projects."'$WORK'".trust_level="untrusted"' \
    -c skills.bundled.enabled=false \
    -c project_doc_max_bytes=0 \
    -c 'skills.config=[{path="<each repo SKILL.md>",enabled=false}]' \
    -c 'openai_base_url="http://<proxy>/openai/v1"' \
    "<task>"
```

- **The factory writes `$RUN/codex`** (`AGENTS.md` with the profile's instructions, `config.toml` with profile MCP servers as gateway URLs) and `$RUN/home/.agents/skills` (profile skills).
- **Untrusted project** stops `.codex/` config, hooks, rules and project MCP servers. **Disabling repo skills** and **`project_doc_max_bytes=0`** cover what trust doesn't.
- **Open fallback:** if `project_doc_max_bytes=0` also removes the factory's global `AGENTS.md`, deliver profile instructions another way (a `model_instructions_file` or similar key, or the first user message). Check the config reference for the right key first; I have not verified one.
- **Evidence** per run: `codex mcp list --json` and `codex debug prompt-input` with the same flags, compared with the expected set. Hooks need a model turn and are checked once, in the live run.

### The model-key proxy (`packages/model-proxy`)

```
sandbox: harness ── ANTHROPIC_BASE_URL=http://proxy/anthropic  + run token ──┐
                    OPENAI_BASE_URL=http://proxy/openai/v1     + run token ──┤
                                                                             ▼
proxy (outside the box): look up token → check provider, path, model → reserve budget
                         → swap in the real key from the proxy's own environment
                         → forward → stream the response back unchanged, counting usage
                                                                             ▼
                                                                api.anthropic.com / api.openai.com
```

- **Tokens.** `RunRegistry.issue(grant)` returns `sfrun_<64 hex>` once. The registry stores only its SHA-256, so a memory dump gives out no working token. A grant names the run, the providers, a model allow-list (exact ids or `prefix*`), a budget and an expiry. `revoke(runId)` kills it early. A wrong, expired or revoked token gets 401 and the upstream is never called. The real key presented as a token also gets 401. Two properties were added after the P0-14b review:
  - *One credential per run, also under a race.* `issue` claims the run id before its first `await`, so concurrent calls for one run (a coordinator retry) yield exactly one token and the rest throw. Before, both could succeed and `revoke` reached only one of them (MP-02).
  - *Liveness is checked again at the reservation.* The token is looked up when the request arrives, but the body is read after that. `reserve` now refuses a run that was revoked or expired in between (401, nothing sent), and nothing is awaited between the reservation and the upstream call (MP-01).
- **Credential swap.** The proxy drops the client's `x-api-key`, `Authorization`, `Cookie`, `Accept-Encoding` and hop-by-hop headers, then adds the real key (`x-api-key` for Anthropic, `Authorization: Bearer` for OpenAI). Other headers (`anthropic-version`, `anthropic-beta`, `content-type`) pass through. Redirects are never followed, because a redirect would carry the key to another host. Upstream `Set-Cookie` and `Content-Encoding` are dropped.
- **Where keys live.** `upstreamsFromEnv(process.env)` reads `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` (and optional `*_UPSTREAM_URL`) in the proxy process only. `assertNoModelKeys` runs on every harness environment before it starts: a secret-shaped variable, or a value shaped like a vendor key, aborts the run. A harness environment is built from scratch (`PATH`, `LANG`, `LC_ALL`, `TERM`, `TMPDIR`, plus the scenario's own variables), never inherited.
- **Routes.** `/anthropic/v1/messages`, `/anthropic/v1/messages/count_tokens`, `GET /anthropic/v1/models[/<id>]`, `/openai/v1/responses`, `/openai/v1/chat/completions`, `GET /openai/v1/models[/<id>]`. Anything else is 403: files, batches, fine-tuning, admin. Paths with `..`, `//` or unusual characters are refused before matching.
- **Model allow-list.** The `model` field of the JSON body must match the grant, or 403. A missing model is refused too.
- **Budget.** A grant has `maxTokens` (input plus cache plus output), optional `maxRequests` and optional `maxUsd` (with a price table; a model without a price is refused). Before forwarding, the proxy **reserves** the worst case: estimated input (body bytes ÷ 3) plus the request's `max_tokens`, `max_completion_tokens` or `max_output_tokens`, or 16 384 if it names none. Over budget gets 402 `budget_exceeded`, so concurrent requests can't overspend together. When the response ends, the reservation is replaced by what the run is charged (next bullet). A stream whose reported usage passes the budget is cut: the client gets an `event: error` with `budget_exceeded` and the upstream connection is aborted. The estimate is deliberately pessimistic, so a run can be refused a little before its budget is spent.
- **What a request is charged (MP-03).** The rule for missing usage is **charge the reserved worst case**; the proxy does not fail closed. By the time a response arrives the provider has done the work and will bill it, so withholding the response would unspend nothing, and charging zero would let a run spend without limit. Concretely, for a 2xx answer on a billable path (`/v1/messages`, `/v1/responses`, `/v1/chat/completions`):
  - The provider's figure is charged only if it is its *final* one: the `usage` of a whole (non-streamed) body, Anthropic's `message_delta`, or any usage object from OpenAI. A usage object whose counts add up to zero counts as missing.
  - Otherwise each part the provider did not settle comes from the reservation: the estimated input if no input count was seen, and for output the larger of what was reported so far and the most the request allowed. This covers a body with no `usage`, a body that is not JSON, a stream that never reports usage (OpenAI chat completions without `stream_options.include_usage`) and a stream cut by either side before its closing report (Anthropic's `message_start` carries only a placeholder for output).
  - A provider error (4xx, 5xx), an unreachable provider and `count_tokens` settle at what was reported, normally nothing: no output was generated.
  - The usage log says which happened in `usageBasis`: `reported` or `reserved`. A harness whose provider never reports usage therefore burns budget at reservation rates, which is visible, not silent.
- **Streaming.** SSE is passed through chunk for chunk with no buffering. A tracker reads `data:` lines on the side for usage (Anthropic `message_start` and `message_delta`, OpenAI chat's final `usage` chunk, Responses `response.completed`) and keeps the largest cumulative counts. A client that disconnects aborts the upstream request (Node only; see the gap below).
- **Usage log.** One `UsageRecord` per request, answered or refused: run id, provider, model, path, status, outcome, streamed, the token counts charged, whether they were reported or reserved (`usageBasis`), duration. It never holds a token or a key (tested).
- **Placement and transport.** The proxy runs in the coordinator, or beside it, outside the sandbox. The sandbox's egress policy allows only the proxy address; everything else stays default-deny (§5.6). The adapter listens on `127.0.0.1` through `node:http`, which works on Node and on Bun. TLS and the Docker-network address are the sandbox work's to decide (P0-06, P0-07); loopback needs none.

### Threat model

| Threat | Mitigation | Residual risk |
| --- | --- | --- |
| A malicious or careless repo ships hooks, `.mcp.json`, skills or CLAUDE.md that run or steer the agent | The recipe leaves out the `project` and `local` sources (Claude) and sets the project untrusted and disables repo skills (Codex). `--strict-mcp-config` always. The `system/init` check fails a run that loaded anything unexpected | Prompt injection through repo *source files and issue text* is still possible; that is gate and approval territory (§2.2, §2.3). A trusted repo is a deliberate opt-in |
| The developer's own skills, hooks, MCP servers and credentials-in-config leak into a run | `CLAUDE_CONFIG_DIR` and `HOME` are run-owned; Codex `CODEX_HOME` and `HOME` likewise | A tool that finds the home from the password database rather than `$HOME` would still reach the real one. The container or a separate OS user removes the developer's home from the box, so the Docker sandbox is the real boundary and the recipe is the second layer. On the local-process runner this stays best effort |
| The agent reads a model key (environment, `/proc`, config files, transcripts, hook output) | The key is never in the sandbox. The run holds `sfrun_…`, useless outside the proxy. The env probe checks the harness's own process tree | The token works against the proxy until it expires or the budget ends. Keep expiries short and budgets small |
| The agent spends the budget fast, or loops | Per-run token and request budget, reservation, mid-stream cut, `--max-budget-usd` and `--max-turns` as a second layer | A run can spend its whole budget on a bad idea. That is what a budget is for |
| The agent spends without being charged: a provider (or a path) that reports no usage, or a stream it hangs up on just before the closing usage report | Unreported work is charged the reserved worst case (above). The estimate is the body size ÷ 3 plus the request's own output limit | The charge is an estimate. It can undercount input for token-dense bodies, and output when a request names no limit and the model produces more than the 16 384 default. Cache tokens are counted only when reported. There is no later reconciliation against the provider's bill |
| The proxy is used to reach other APIs or hosts | Fixed upstream per provider, path allow-list, no redirects, model allow-list | The proxy trusts the upstream not to echo request headers into responses; it does not scrub responses |
| Token replay after the run | Expiry, `revoke` at teardown, hash-only storage. One token per run even when `issue` is raced, and a second liveness check at the reservation, so a request whose body was still arriving when the run died is not sent | A request already sent when the run is revoked runs to its end and is charged. Revocation does not cut a stream in flight; the budget does |
| Harness traffic to other vendor endpoints (updates, telemetry, claude.ai connectors) | `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `ENABLE_CLAUDEAI_MCP_SERVERS=false`, default-deny egress | Whatever egress the sandbox allows |
| Host-level managed settings change what loads | Preflight refuses a host that has managed settings | Not built yet; managed settings can't be overridden from the run |
| Dependency or plugin supply chain | No marketplaces; plugins only from `--plugin-dir`, rendered and digest-checked by the resolver (§5.7) | Same as the resolver's |

### Phase 1 live checks (the first live run)

Run these once, at the start of Phase 1, on a machine with the real keys in the **runner's** environment only (never in a harness's). Keep a budget cap on the keys. Expected cost: a few tens of thousands of tokens on a small model per harness.

**Setup**
```sh
source ~/.nvm/nvm.sh && nvm use && bun install
export SF_ALLOW_LIVE=1                # confirms the run calls a model; the runner refuses without it and in CI
export ANTHROPIC_API_KEY=…            # read by the proxy only
export OPENAI_API_KEY=…
```

**C1. Claude Code matrix**
```sh
bun spikes/harness-isolation/run.ts --live --harness claude --out /tmp/sf-p0-04-live
```
Pass when **all** hold:
1. Exit status 0 and no `PROBLEM` lines.
2. `claude.baseline` passes. This is the control: every `L` canary is seen, so the probe channel and the `system/init` fields work. If it fails, the run is inconclusive, not a pass.
3. Every other scenario passes, so no `-` cell is seen and no `L` cell is missing. In `claude.recipe`, `init.skills` is exactly `canary-factory-skill` and `canary-factory-plugin:canary-plugin-skill`, `mcp_servers` exactly `canary-factory-mcp`, `plugins` exactly `canary-factory-plugin`.
4. The `env_check` line in each probe log lists no secret-shaped variable except `ANTHROPIC_API_KEY`, and its `key_prefix` is `sfrun_`.
5. `grep -rF -- "$ANTHROPIC_API_KEY" /tmp/sf-p0-04-live` finds nothing (exit status 1). The runner already scans each harness's output for the key; this scans every evidence file too.
6. Record every starred (inferred) cell's observed value in this ADR, and fix `expectations.ts` where the docs were wrong. If `disableBundledSkills` does not hide bundled skills, add them to the exact-set allowance, with a comment saying so.

**C2. Codex matrix**
```sh
bun spikes/harness-isolation/run.ts --live --harness codex --codex-exec --codex-model <a cheap model id> --out /tmp/sf-p0-04-live
```
Pass when:
1. Exit status 0, no `PROBLEM` lines.
2. `codex.baseline` passes (the control).
3. In `codex.recipe`: no repo or developer marker in `debug prompt-input`; `mcp list` shows only `canary-factory-codex-mcp`; the factory skill is listed.
4. **Settle the two inferred cells:** whether `project_doc_max_bytes=0` removes the repo `AGENTS.md` (`codex.repo.agents_md` in the recipe) and whether it also removes the factory `AGENTS.md` (`codex.factory.agents_md`, informational). Write the answer here. If it removes both, choose the instruction-delivery fallback above.
5. **No model call for the two debug steps:** the runner prints one `proxy:` line per request. There must be none between the start and the end of `codex-mcp` and `codex-prompt-input`. (If there is one, tell the lead: those steps then cost tokens and need a budget.)
6. **Hooks:** in `codex.trusted-repo` and `codex.baseline` with `--codex-exec`, the repo and developer `hooks.json` canaries are not seen (untrusted hooks stay inert), and the run does not need `--dangerously-bypass-hook-trust`.
7. Replace the hand-written Codex samples in `spikes/harness-isolation/test/samples.ts` with the recorded `debug prompt-input` and `mcp list --json` output, and rerun the tests.

**C3. The proxy with the real harnesses and APIs**
1. Claude Code accepts `ANTHROPIC_API_KEY=sfrun_…` with `ANTHROPIC_BASE_URL=<proxy>/anthropic`: the run completes with a `result` event of subtype `success`. Codex does the same with `CODEX_API_KEY` and `openai_base_url`.
2. Streaming works: the harness prints partial output before the run ends (use `--include-partial-messages` once), and the proxy's usage record is within a few percent of the harness's own `result.usage`.
3. Budget cut: start a run with `maxTokens: 500`. The harness must stop with the 402 surfaced as an error, and the proxy log must show `refused_budget` or `cut_budget`.
4. The upstream sees only the real key: run the proxy against a recording upstream (the test's fake upstream, bound to `127.0.0.1:55690`) for one real harness request and confirm the recorded headers hold the real key and not the run token. Already covered by unit tests; this confirms it with the real client's headers.
5. **Codex transport:** confirm the Responses API reaches the proxy over plain HTTP (SSE). If Codex 0.172 prefers WebSocket for Responses, the proxy refuses the upgrade; find the config switch that disables it, or add an upgrade path (open question 5).
6. Token header: confirm Claude Code sends the token as `x-api-key` and Codex as `Authorization: Bearer`. The proxy accepts either on either route, so a mismatch does not break a run.

**C4. Sandbox check (needs P0-06's Docker sandbox)**
Repeat C1 and C2 with the recipe inside a container whose egress is default-deny except the proxy. Pass when the recipe scenarios give the same results and a `curl https://api.anthropic.com` from inside fails.

## Consequences

- P0-03's `HarnessDriver.start()` takes an **isolation spec** (home, config dir, flags, expected `system/init` set) and builds the environment from scratch. It must call `assertNoModelKeys`-style checks and fail the run if the init event does not match. Both pieces are written here and can move into `packages/harness`.
- The coordinator embeds `createModelProxy`, issues one token per run from the TaskProfile (providers, models, budget, expiry) and revokes it at teardown. The usage log feeds the ledger's cost view (§5.5 costs).
- Profile instructions go through the factory-owned `CLAUDE.md` and Codex `AGENTS.md`, not through the repo. This changes §5.4's "Repo-supplied config … off unless the repo is marked trusted": it holds for hooks, `.mcp.json` and skills; repo CLAUDE.md and AGENTS.md are read by the factory, not auto-loaded.
- Architecture plan edits for the lead (§5.4 harness isolation): add `--settings` for the probe, `ENABLE_CLAUDEAI_MCP_SERVERS=false`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, the Codex untrusted-project and `skills.config` rules, and the fact that `--setting-sources` alone leaves user-scope MCP servers loaded.
- `docs/decisions/README.md` lists ADR-0002 as "deferred to Phase 1, open". It is now provisional, owner P0-04.

## Not verified

- **No agent was run.** Every `L` and `-` is from documentation. Fifteen cells are marked inferred (`*`), which come down to four questions: whether `CLAUDE_CONFIG_DIR` alone hides the developer's skills, commands, subagents, CLAUDE.md and `~/.claude.json`; whether `--plugin-dir` works alongside `--setting-sources`; whether `project_doc_max_bytes=0` stops Codex reading AGENTS.md; and whether it also stops the global one. They are the likeliest to be wrong.
- **Whether the docs match the shipped binaries** (Claude Code 2.1.331, Codex 0.172.0). The probe channel, the `system/init` field names and the hook inputs follow the docs' SDK reference, not a recorded stream.
- **`codex debug prompt-input` and `codex mcp list --json`**: their output shape is not documented (I assumed JSON, matched by substring), and I did not run them. That includes whether they call a model.
- **A trusted-repo Claude run's hooks in `-p`** and whether `InstructionsLoaded` fires for `.claude/rules` and for the `local` file.
- **`--plugin-dir` together with `--setting-sources user`.** The docs don't say; the matrix infers it works.
- **`disableBundledSkills`** hiding bundled skills in `system/init`.
- **Hooks and `env` visibility inside the harness's process tree** on Linux versus macOS.
- **Managed settings and MDM** on the machine that runs this. None was checked, and the recipe can't override them.
- **Windows.** Nothing here was considered.
- **The proxy against the real vendor APIs**: SSE event shapes (`message_start`, `message_delta`, `response.completed`, the chat `usage` chunk) come from vendor docs and my memory of them. Usage extraction is unit-tested against hand-written events.
- **Bun client disconnects.** On Bun 1.2.15, `node:http` does not report a client that drops after sending a body, so a stream whose client vanishes keeps running upstream until the budget or the upstream ends it. The test is skipped on Bun (`it.skipIf`) and passes on Node 24. The fix is a `Bun.serve` adapter file with the Node one as its twin (AGENTS.md allows that). I didn't build it: nothing in Phase 0 needs it, and a disconnected run is capped by its reservation.
- **The missing-usage charge against real bills.** The worst-case charge is checked against fake upstreams only. How far the body-size estimate is from real input counts, and how often real traffic lands on `usageBasis: reserved`, is unknown until the Phase 1 live check (C2 item 2 compares the proxy's record with the harness's own `result.usage`).
- **Anthropic streams with more than one `message_delta`.** The tracker treats the first `message_delta` that carries usage as the closing report. If a stream sends several and is cut after the first, the output counted is what that one reported.
- **What would change the decision:** a failed control scenario (the probe doesn't work), a repo-level surface that loads under the recipe, a harness that needs a real key in its own environment, or a Codex transport the proxy can't carry.

## Open questions

1. **Repo CLAUDE.md and AGENTS.md.** I chose: the factory reads them and delivers a reviewed copy through the factory-owned instructions file, so provenance is in the ledger and the harness's own discovery stays off. The alternative is to turn on the `project` source for instructions, which also turns on repo hooks, skills and commands. The lead should confirm.
2. **Where profile skills live for Codex.** Decided: `$RUN/home/.agents/skills` in a throwaway home, never the repo tree, so they can't land in the agent's PR (matches the research note).
3. **Managed-settings preflight.** Needs a host check that refuses to start when managed settings, MDM policy or server-managed settings apply. Phase 1.
4. **A Claude-only AGENTS.md fixture** (a repo with AGENTS.md and no CLAUDE.md) to test that the recipe also hides it. The docs say the `InstructionsLoaded` hook doesn't fire for it, so detection would need the model to quote it.
5. **Codex over WebSocket.** The proxy carries plain HTTP and SSE only. If Codex's Responses transport needs WebSocket, either switch it off by config or add an `Upgrade` path to the adapter.
6. **Proxy transport security.** Loopback is fine for the local-process runner; a Docker or remote runner needs a decision between a private network address, mTLS or a unix socket (P0-06, P0-07).
7. **Token price table.** `maxUsd` budgets need a maintained model price list. Tokens-only budgets work without one.
8. **Codex model ids.** The runner doesn't hard-code one; pass `--codex-model`. The live check's grant for OpenAI is `gpt-*` unless the flag narrows it.
9. **Reconciling reserved charges.** The P0-14b review suggested correcting a reserved charge once the provider's accounting is available (a usage API or the invoice). Not built: nothing in Phase 0 reads provider accounting. Until it is, a `reserved` record stays an overestimate on purpose.
10. **Asking for usage on the client's behalf.** The proxy could add `stream_options.include_usage` to OpenAI chat requests so those streams report usage. It does not, because it forwards bodies unchanged. Worth deciding once a harness that uses chat completions is in scope (Codex uses the Responses API, which always reports).

## Results (Phase 0)

| Check | Command | Result |
| --- | --- | --- |
| Whole repo | `bun run check` | passes (lint, typecheck, UI check, Vitest on Node 24, `bun test`) |
| Proxy, Node 24 | `npx vitest run packages/model-proxy` | 54 tests pass (34 before P0-20; 3 are the P0-14b review's proofs for MP-01 to MP-03, 17 are new) |
| Proxy, Bun | `bun test packages/model-proxy` | 53 pass, 1 skipped (client hang-up, see above) |
| Proxy mutations | `spikes/gateway/run.sh --mutations` | removing the MP-01, MP-02 or MP-03 fix fails the named review test (3 of the mutations listed in ADR-0006) |
| Spike, Node 24 | `cd spikes/harness-isolation && npx vitest run` | 43 tests pass |
| Spike, Bun | `cd spikes/harness-isolation && bun test` | 43 tests pass |
| Spike typecheck | `npx tsc -p spikes/harness-isolation/tsconfig.json` | clean |
| Dry run, Bun and Node | `bun spikes/harness-isolation/run.ts` and `node spikes/harness-isolation/run.ts` | fixture valid (39 files, 0 warnings), 15 scenarios built, commands printed, no agent started |
| Live guard | `bun spikes/harness-isolation/run.ts --live` | exit 2 without `SF_ALLOW_LIVE=1`; exit 2 under `CI` |
| Live plumbing, no model | `test/live-plumbing.test.ts` | with a fake `claude` and a fake upstream: the proxy starts, the harness gets a clean environment and a run token, the fake upstream receives the real (fake) key, a leaking `system/init` fails the scenario |

The live-plumbing test caught one real bug while I wrote it: the runner used a blocking spawn while the proxy lived in the same process, which deadlocks. It now uses an async spawn.

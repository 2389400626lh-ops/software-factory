# ADR-0006: MCP gateway and credential broker

- **Status:** proposed
- **Date:** 2026-11-24
- **Task:** P0-08 · **Author:** task agent (Claude Fable 5.2)
- **Plan sections:** docs/architecture-plan.md §5.6, §5.7, §2.1, §10 (risk row "Gateway or broker becomes the new attack surface")

## Question

Can open-source **agentgateway**, together with a credential broker we write ourselves, be the security boundary between an agent and its tools? The boundary has two jobs:

1. An agent sees and can call only the tools its task profile allows.
2. No real credential ever enters the sandbox.

A second question from the plan: is agentgateway's token exchange open source, or enterprise-only?

## Answer in short

- **Go, with conditions.** agentgateway v1.7.0 (open source) does the gateway's job. Our broker does the token exchange. All 33 end-to-end negative tests pass against the real gateway, on Node 24 and on Bun.
- **Token exchange is split.** The open-source gateway is an RFC 8693 *client*: it can ask a token service for an upstream token. The token *service* (Solo's "STS", which mints and stores tokens) is enterprise-only. So the broker has to be ours, as the plan assumed, and the gateway can call it with no glue code.
- **The defaults are not safe.** Five agentgateway defaults would each have opened a hole. The config in this spike closes them, and a mutation check proves the tests notice when one is reopened. The gateway config must therefore be generated and linted by us, never written by hand.

## Options considered

| Option | For | Against |
| --- | --- | --- |
| **A. agentgateway (open source) + our broker as an RFC 8693 token service.** The gateway's built-in `backendAuth.oauthTokenExchange` policy calls the broker. **Chosen.** | Works today with no custom gateway code. Per-tool CEL policy on token claims. Apache-2.0. About 20 MiB of memory. Standard protocol between the two, so either side can be replaced. | Several unsafe defaults (below). Behaviour we depend on is read from source, not promised in docs. Young project: 4 minor releases in 3 months. |
| B. agentgateway + `extAuthz` with hand-built token requests in CEL | Also open source; upstream ships an example | More config for the same result. No reason to prefer it now that the built-in policy exists. |
| C. Solo Enterprise for agentgateway (its STS, elicitation, token storage) | Token service and upstream consent flows are built in | Commercial. Runs in a Kubernetes controller. Upstream credentials would live in a vendor component. Does not fit a local-first open-source product. |
| D. Pomerium as the gateway | Named as the alternative in the plan; has an upstream OAuth vault | **Not evaluated in this spike.** Remains the fallback. |
| E. Write our own MCP gateway | Full control of defaults | Months of work to re-create MCP session handling, multiplexing and list filtering. Only worth it if A fails. |
| F. Pass the run token through to upstream servers | No broker needed | Forbidden by the MCP authorization spec, and it would put a credential usable upstream in the agent's hands. The tests show upstream servers reject it. |

## What we built

- **`packages/broker`** (`@agentrail/broker`): the token service, runtime-neutral TypeScript, one dependency (`jose`).
  - RFC 8693 token exchange: run token in, short-lived upstream access token out, bound to one upstream server (RFC 8707 `resource`).
  - Run tokens: mint and verify. Claims follow §5.6, with one change (see Consequences).
  - A run registry. The broker serves only runs the coordinator has started, and stops the moment one ends.
  - A vault for refresh tokens, keyed by (issuer, subject, resource). Refresh tokens are read in one place and returned nowhere.
  - `private_key_jwt` client authentication in both directions. No shared secret exists anywhere in the system.
  - Run lifecycle commands (`run.start`, `run.end`) as short-lived JWTs signed by the coordinator.
  - Preflight: a run whose profile needs a missing connection is refused before it starts (`needs_connection`).
  - A simulated upstream authorization server for tests (`@agentrail/broker/testing`): refresh-token rotation with reuse detection, revocation, introspection.
- **`spikes/gateway`**: agentgateway v1.7.0 in Docker in front of two mock MCP servers, wired to the broker. See its [README](../../spikes/gateway/README.md).

### How a call flows

1. The coordinator mints a run token (ES256, audience = the gateway) and tells the broker the run has started.
2. The agent's request reaches the gateway carrying the run token. The gateway checks signature, issuer, audience and expiry against the coordinator's JWKS.
3. One CEL rule decides, per tool, whether the run may see or call it: `mcp.tool.target in jwt.allowed && mcp.tool.name in jwt.allowed[mcp.tool.target].tools`.
4. For each upstream request, the gateway asks the broker to exchange the run token. It authenticates with a signed assertion.
5. The broker re-verifies the run token itself, checks the run is alive, checks the target and scope against the token's `allowed` claim, and returns an upstream token for that one server.
6. The upstream server accepts the token only if it was issued for that server.

## Evidence

Reproduce with `spikes/gateway/run.sh --mutations`. Result on 2026-11-24 (macOS arm64, Docker 29.9.3, Bun 1.2.15, Node 24.22.3): exit 0 in 84 s (15 s without the mutation check).

| Check | Result |
| --- | --- |
| Broker unit tests, no Docker (`bun run check`) | 73 pass on Vitest/Node 24, 73 pass on Bun |
| End-to-end tests against the real gateway | 33 pass on Vitest/Node 24, 33 pass on Bun |
| Mutation check: 18 controls removed one at a time | 18 of 18 caught by the named test |
| Token or key material in the logs of 6 containers | none in 747 lines |
| Repo `bun run check` | passes |

Pinned versions:

- agentgateway **v1.7.0** (2026-10-27), source commit `26f5aebe99a36a037fe54f8080a608aca5547e15`, image `cr.agentgateway.dev/agentgateway:v1.7.0@sha256:60216aafb03d37f94e952ff3d51d2f630a65b10ecaebdc0a864882f92610c45b`. Apache-2.0.
- `oven/bun:1.2.15-alpine@sha256:37b37b8c…5aacb` runs the TypeScript services.
- `jose` 6.2.18, `@modelcontextprotocol/sdk` 1.32.2, `fast-check` 4.11.0. All MIT.

### Threat model, and the test that proves each control

Tests are named by their `describe` block. "e2e" is `spikes/gateway/test`; "unit" is `packages/broker/test`.

| # | Threat | Control | Proved by |
| --- | --- | --- | --- |
| T1 | An agent (possibly prompt-injected) learns about tools outside its profile | CEL allow rule filters `tools/list` per request | e2e *hidden tools are not listed*: the list equals the profile exactly, and the reply contains no trace of hidden tool names |
| T2 | The agent calls a tool outside its profile, including without asking for the list first | The same CEL rule is evaluated on every `tools/call` | e2e *a call outside the allowed list is refused*: in a session; as a direct JSON-RPC call with no session, with a session but no `tools/list`, and with a forged session id; under 18 name variants; in a JSON-RPC batch. The upstream server records zero calls each time |
| T3 | The agent reaches prompts or resources instead of tools | With an allow rule present, everything that does not match is denied | e2e *prompts, resources and resource templates are hidden and unreadable* |
| T4 | A low-privilege run rides a session opened by a privileged run | Authorization uses the token on the current request, not the session | e2e *on a session that a more privileged run opened*; a session id with no token gets 401 |
| T5 | A real credential reaches the agent | Upstream tokens exist only between gateway and upstream. Refresh tokens exist only in the broker | e2e *no credential reaches the agent* scans every reply body and header; `run.sh` step 7 scans every container log; unit *never writes token material to the audit trail or returns a refresh token* |
| T6 | A leaked run token is used somewhere else | The run token's audience is the gateway only. Upstream servers accept only tokens issued for themselves | e2e *a token with the wrong audience is rejected upstream*: sent directly to an upstream server; passed through by a misconfigured gateway route; and a real upstream token sent to the wrong server. e2e *rejects a token with the wrong audience* at the gateway |
| T7 | Someone holding a run token asks the broker for an upstream token directly | The broker exchanges only for a gateway that proves its key (`private_key_jwt`, one-time assertions) | e2e *a valid run token alone does not buy an upstream token*; unit *token exchange: who may ask* (6 tests) |
| T8 | A token is used after it expired | Gateway checks `exp`. Broker checks it again with no leeway, and never reports a lifetime past the run's | e2e *rejects an expired token*; e2e *a token that expired seconds ago gets nothing* |
| T9 | A token is reused after the run ended, or belongs to a run that never started | The broker serves only registered, live runs. The gateway does not cache exchanged tokens. The run's upstream tokens are revoked | e2e *a token reused after its run ended is refused, on old and new sessions*; e2e *a token for a run the coordinator never started is refused*; unit *run lifecycle* (6 tests) |
| T10 | A forged or edited run token | ES256 signatures checked by the gateway and again by the broker. `alg: none` and HS256 refused | e2e *rejects a forged, re-signed or edited token* (7 variants); unit *run token* (15 tests) |
| T11 | The gateway is misconfigured or confused | Upstream audience checks, and the broker's scope cap, hold on their own | e2e against listener 59002: passthrough, wrong target, and no rules at all. In the last case the destructive call still fails upstream with `insufficient_scope` |
| T12 | A run gets more scope than its profile allows | The broker caps scope at the run's maximum, refuses empty scope, and refuses an upstream response that widens it | unit *token exchange: what a run may reach*, including a property test over random allowed sets, targets and scopes (150 cases) |
| T13 | A refresh token is stolen, or a rotation race kills the connection | Refresh needs the broker's private key. One refresh at a time per connection | unit *refresh tokens stay in the broker*: 30 concurrent exchanges cause 6 refreshes, never 2 at once, with zero reuse detections |
| T14 | Someone forges "start run" or "end run" | Commands are JWTs signed by the coordinator, with their own `typ` and `aud`, valid once, for at most 2 minutes | unit *admin commands* (5 tests); e2e *a run token is not an admin credential* |
| T15 | One run uses another run's upstream token | Tokens are cached per run and never shared | unit *gives each run its own upstream token*; unit *revokes the run's upstream tokens … when the run ends* leaves the other run's token live |

**The mutation check** is what makes this table trustworthy. `scripts/mutation-check.ts` removes one control, reruns the tests and expects a specific test to fail. It found two cases where one e2e test still passed, because a second independent check blocked the same attack: an ended run is stopped by the run registry *and* by the token source, and a just-expired token is stopped by strict verification *and* by the lifetime cap. Those mutations now remove both layers.

### What is enterprise-only

Checked against the v1.7.0 source and Solo.io's documentation.

| Capability | Where |
| --- | --- |
| RFC 8693 token-exchange client (`backendAuth.oauthTokenExchange`) | **Open source**, since v1.4.0 (2026-07-27, PR #2189) |
| RFC 7523 JWT-bearer grant; Cross App Access (ID-JAG) client | **Open source**, since v1.4.0 |
| Client authentication with `private_key_jwt`, `client_secret_basic` or `client_secret_post` | **Open source** |
| JWT validation, CEL tool authorization, per-target conditions, MCP multiplexing | **Open source** |
| A token service that mints and signs tokens (Solo "STS"), with impersonation and delegation | **Enterprise** |
| Elicitation (upstream consent flows) and upstream token storage | **Enterprise** |
| Brokered OAuth issuer, connectors, identity service | **Enterprise** |

The earlier secondary source ("STS and `sub`/`act` exchange are Enterprise") was half right: the service is enterprise, the client is not. Our broker replaces every enterprise item we need. It does not replace elicitation: connecting a server is the factory's own OAuth flow (§5.6 flow 1), which this spike simulates.

### agentgateway defaults that had to be changed

Each one is a finding from this spike. The first five are security-relevant.

| # | Default behaviour in v1.7.0 | Risk | What the spike does |
| --- | --- | --- | --- |
| 1 | A route with **no `mcpAuthorization` rules allows every tool** | A missing or empty rule block is fail-open | Always one allow rule. Pinned by the e2e test on the `/no-rules` route |
| 2 | Exchanged tokens are **cached** (8,192 entries, until they expire) | A run that ended keeps working until the cached upstream token expires. The mutation check confirms it | `cache.maxEntries: 0`. The broker caches per run instead |
| 3 | JWT expiry has a fixed **60 s leeway** (the `jsonwebtoken` default; no config field) | A run token is accepted by the gateway for 60 s after `exp` | The broker allows no leeway, so nothing upstream can be reached. Pinned by an e2e test |
| 4 | **MCP session ids are readable** base64 JSON unless `SESSION_KEY` is set. The gateway then tries to write a generated key into its own config file | Session ids disclose target names; the config mount must be writable | `SESSION_KEY` generated at runtime; config mounted read-only |
| 5 | The access log prints the **path with its query string** | A token placed in a URL is logged. The log scan caught exactly this | `logging.fields` replaces `http.path` with `request.path` |
| 6 | With several targets on one route and `failureMode: failClosed`, `initialize` contacts **every** target | A run whose profile omits one server cannot open a session at all | Per-target `condition: '"<name>" in jwt.allowed'` |
| 7 | YAML merge keys (`<<:`) are rejected | Config templating surprise | Config written out in full |

Other observed behaviour worth knowing:

- A refused tool call returns HTTP 400 with JSON-RPC error `-32602 "unknown resource"`. It does not confirm the tool exists.
- JSON-RPC batches are rejected.
- A session id is self-contained and is not invalidated by `DELETE`. This is harmless only because every request is authorized on its own token.
- `ping`, `logging/setLevel` and similar methods with no tool, prompt or resource identity are forwarded upstream (with a properly exchanged token).
- The admin UI and stats listeners are on by default; the spike turns both off.

### Cost

One local run, 300 sequential calls each:

| Path | p50 | p95 |
| --- | --- | --- |
| `tools/call` through the gateway, with a token exchange on every call | 1.5 ms | 2.5 ms |
| A refused `tools/call` (CEL deny, nothing upstream) | 0.4 ms | 0.5 ms |
| Baseline: one HTTP round trip to a container | 0.2 ms | 0.4 ms |

The gateway container used about 20 MiB of memory; its image is 102 MB. Turning the gateway's token cache off therefore costs about 1 ms per call, which is negligible next to a model call.

## Decision

**GO WITH CONDITIONS:** adopt agentgateway (open source) as the MCP gateway and build the credential broker ourselves, as `packages/broker` begins to.

Conditions:

1. **Pin the gateway by digest and rerun this spike's tests on every upgrade.** Several controls rest on behaviour read from source, not documented guarantees: allow-rule semantics, per-target `condition`, the 60 s leeway, cache behaviour. `spikes/gateway/run.sh` becomes a required CI job for any gateway version bump.
2. **Generate the gateway config; never hand-write it.** A generator plus a lint must enforce: an allow rule on every MCP route, `jwtAuth` in `strict` mode with an audience, `cache.maxEntries: 0`, no `passthrough`, `failureMode: failClosed`, a `condition` on every target, `SESSION_KEY` set, admin UI off, query strings out of the log.
3. **The broker stays the authority.** It must never trust that the gateway checked something. Every check in `exchangeToken` is the broker's own, and that property is tested.
4. **Close the gaps in "Not verified"** that matter before a real credential is used: TLS on every hop, durable run registry and vault, and the egress proxy that keeps the run token out of the sandbox.

## Consequences

What this commits us to:

- We own a token service. It is small (about 1,850 lines with comments), but it is security-critical and needs the cross-vendor review the plan schedules (P0-14).
- The coordinator must tell the broker when a run starts and when it ends. Both are effects in the core engine's outbox. `run.start` happens before the sandbox starts and doubles as the connection preflight. `run.end` must be delivered even if the coordinator crashes mid-run.
- A gateway upgrade is a security change, not a routine dependency bump.

Proposed changes to the architecture plan (for the lead to make):

- **§5.6, "may be enterprise-only":** resolved. The open-source gateway has an RFC 8693 client since v1.4.0. The token service is enterprise-only, which is why the broker is ours.
- **§5.6, run token claims:** `act` should be an object, `act: { sub: "bot:<team>" }`, as RFC 8693 §4.1 defines it. "Allowed servers and tools, and maximum scopes" becomes one claim: `allowed: { "<server>": { resource, tools, scopes } }`, keyed by the gateway target name.
- **§5.7 and the TaskProfile schema (P0-01):** an MCP server name must match `^[a-z][a-z0-9-]{0,62}$`. agentgateway joins target and tool with `_`, so a `_` in a server name would make `<server>_<tool>` ambiguous. Agents see tools as `<server>_<tool>`.
- **§5.6, expiry:** a run token is dead for upstream purposes at `exp` exactly, although the gateway itself accepts it for 60 s more.
- **§5.6, "everything is revoked at teardown":** the broker revokes the run's upstream tokens where the upstream supports RFC 7009. Where it does not, the bound is the upstream token's own lifetime. The token never leaves the gateway and the broker either way.

## Not verified

| What | Why not | Would it change the decision? |
| --- | --- | --- |
| **Keeping the run token out of the sandbox.** The egress proxy that attaches it (§5.6) is not built. The tests hold the run token directly | Out of scope for P0-08 | No. The tests show the stronger property: an agent that *does* hold its run token can still do only what its profile allows, and cannot obtain an upstream credential |
| **TLS and mTLS.** Every hop in the spike is plain HTTP on a private Docker network | Kept the spike small | No, but required before real credentials |
| **A real agent harness** (Claude Code, Codex) as the MCP client | No live agent runs in Phase 0. Covered by the official MCP TypeScript SDK client and raw JSON-RPC | Possibly: a harness could handle `<server>_<tool>` names or the 400 on refused calls badly. Check in Phase 1 |
| **Real upstream authorization servers** (GitHub, Linear, Sentry, Okta) | No real credentials in Phase 0 | Details, not direction. Some issue tokens that cannot be shortened or revoked |
| **Enterprise-Managed Authorization (ID-JAG)** and the 403 `insufficient_scope` step-up flow | Not built | No |
| **Linux hosts.** Developed and run on macOS arm64 with Docker Desktop only | No Linux machine in this task | No. The compose file runs containers as the invoking user so the key file is readable on Linux, but that is untested |
| **Coordinator key rotation** as seen by the gateway's JWKS cache | Not tested | No |
| **Server-to-client traffic** (sampling, elicitation, the SSE `GET` stream) through the gateway | Not exercised | Possibly, for harnesses that use it |
| **Load, rate limits and denial of service** | Latency was measured sequentially on one machine | No |
| **Restart behaviour.** The run registry and vault are in memory. After a broker restart every run is unknown, which fails closed, and every connection is gone | Durable storage belongs with the core engine (P0-02) | No |
| **More than one gateway or broker instance.** Replay caches are per process | Single instance only | No, but needs a shared store before scaling out |
| **Tool arguments.** A run allowed `read_issue` can read any issue the bot can | Not built. CEL can see `mcp.tool.arguments` | No |
| **A compromised gateway.** It holds its client key and sees run tokens in transit, so it could exchange tokens for any live run, within each run's allowed set | Inherent to a gateway | No. It bounds the blast radius to live runs |
| **A compromised coordinator signing key.** It signs both run tokens and lifecycle commands | Design question, below | No |
| **Pomerium** | Not evaluated | It stays the fallback, unranked |
| **Solo's enterprise documentation** was read through a summarizing fetcher, not as raw pages. Licensing and pricing were not consulted | Tooling | No. The open-source side was verified in source and by running it |

## Open questions

1. **One URL or one per server?** The spike uses one multiplexed `/mcp` with per-target conditions. The research notes sketched `mcp-gw/<run-id>/<server>`. One URL means one MCP entry in the harness config and stable `<server>_<tool>` names; per-server URLs would isolate failures better. Chosen: one URL, because it worked and keeps harness config smallest.
2. **Whose connection does a run use?** The broker uses the `act.sub` (bot) connection for everything. §5.6 allows a requester's own grants for reads "if policy allows". That needs a policy input the run token does not carry yet.
3. **Separate keys for run tokens and lifecycle commands?** Today one coordinator key signs both, separated by `typ` and `aud`. A second key would limit what a leaked run-signing key can do.
4. **Upstream tokens that live too long.** A GitHub App installation token lives an hour; some Sentry tokens never expire. The broker cannot shorten them. Options: rely on the token never leaving the gateway, or proxy such upstreams so the token is not even sent by the gateway.
5. **Where do the run registry and vault live?** Probably a projection in the core engine's store and the secret backends of §5.6. Phase 1.
6. **Upstream contributions worth making:** a configurable JWT leeway, and a default-deny switch for `mcpAuthorization`.
7. **Should the gateway-to-broker hop also use mTLS?** `private_key_jwt` authenticates the gateway; mTLS would also protect the run token in transit and bind it to the connection.

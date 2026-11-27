# ADR-0006: MCP gateway and credential broker

- **Status:** proposed
- **Date:** 2026-11-24
- **Task:** P0-08 · **Author:** task agent (Claude Fable 5.2)
- **Amended:** 2026-11-24 by P0-20, after the cross-vendor review P0-14b ([docs/reviews/p0-14b-gateway.md](../reviews/p0-14b-gateway.md)). The review's ten gateway and broker findings (GW-01 to GW-10) are fixed. What changed in the threat model and the guarantees is in "What the P0-14b review changed" below; the tables in this ADR describe the system after the fixes.
- **Plan sections:** docs/architecture-plan.md §5.6, §5.7, §2.1, §10 (risk row "Gateway or broker becomes the new attack surface")

## Question

Can open-source **agentgateway**, together with a credential broker we write ourselves, be the security boundary between an agent and its tools? The boundary has two jobs:

1. An agent sees and can call only the tools its task profile allows.
2. No real credential ever enters the sandbox.

A second question from the plan: is agentgateway's token exchange open source, or enterprise-only?

## Answer in short

- **Go, with conditions.** agentgateway v1.7.0 (open source) does the gateway's job. Our broker does the token exchange. All 50 end-to-end tests pass (42 against the default stack, 8 against the negative controls) against the real gateway, on Node 24 and on Bun.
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
  - A vault for refresh tokens, keyed by (issuer, subject, resource). Refresh tokens are read in one place and returned nowhere. A grant is written only through `broker.connect` and removed through `broker.disconnect`; both take effect for active runs at once.
  - A record of every upstream access token received for a run, kept until the authorization server confirms its revocation or it expires. The per-run cache says which token to hand out; this record says what still has to be revoked.
  - `private_key_jwt` client authentication in both directions. No shared secret exists anywhere in the system.
  - Run lifecycle commands (`run.start`, `run.end`) as short-lived JWTs signed by the coordinator.
  - Preflight: a run whose profile needs a missing connection, or a scope its connection was never granted, is refused before it starts (`needs_connection`, with `insufficient_scope` and the missing scopes per resource).
  - A simulated upstream authorization server and a resource-server token check for tests (`@agentrail/broker/testing`): refresh-token rotation with reuse detection, revocation, and introspection (RFC 7662) that a resource server must consult.
- **`spikes/gateway`**: agentgateway v1.7.0 in Docker in front of two mock MCP servers, wired to the broker. The default stack has one gateway listener. The gateway that is wrong on purpose (the negative controls) is a separate, opt-in container with its own client identity and run-token audience. See its [README](../../spikes/gateway/README.md).

### How a call flows

1. The coordinator mints a run token (ES256, audience = the gateway) and tells the broker the run has started, naming each upstream server the run needs and the scopes it needs there. The broker checks those against the stored grants before it registers the run.
2. The agent's request reaches the gateway carrying the run token. The gateway checks signature, issuer, audience and expiry against the coordinator's JWKS.
3. One CEL rule decides, per tool, whether the run may see or call it: `mcp.tool.target in jwt.allowed && mcp.tool.name in jwt.allowed[mcp.tool.target].tools`.
4. For each upstream request, the gateway asks the broker to exchange the run token. It authenticates with a signed assertion.
5. The broker re-verifies the run token itself, checks the run is alive, checks the target and scope against the token's `allowed` claim, and returns an upstream token for that one server.
6. The upstream server accepts the token only if it was issued for that server and the authorization server says it is still live (introspection on every request, no cache).
7. When the run ends, the broker marks it dead, cancels its queued requests and revokes every token it received for the run. The reply says how many revocations are still pending.

## Evidence

Reproduce with `spikes/gateway/run.sh --mutations`. Result on 2026-11-24 after P0-20 (macOS arm64, Docker 29.9.3, Bun 1.2.15, Node 24.22.3): exit 0 in 159 s (24 s without the mutation check).

| Check | Result |
| --- | --- |
| Broker unit tests, no Docker (`bun run check`) | 102 pass on Vitest/Node 24, 102 pass on Bun (73 before P0-20) |
| End-to-end tests against the default stack (one gateway listener) | 42 pass on Vitest/Node 24, 42 pass on Bun |
| Negative-control tests against the opt-in second gateway | 8 pass on Vitest/Node 24, 8 pass on Bun |
| Mutation check: 35 controls removed one at a time | 35 of 35 caught by the named test (18 before P0-20) |
| Token or key material in the logs of 7 containers | none in 812 lines |
| Repo `bun run check` | passes |

The 13 assertions the P0-14b review left skipped are un-skipped and pass. One was adapted: GW-07's `run.start` now carries the scopes, as the review said it would have to.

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
| T9 | A token is reused after the run ended, or belongs to a run that never started | The broker serves only registered, live runs. The gateway does not cache exchanged tokens, and requests still waiting for a refresh are cancelled without calling the provider. The broker revokes upstream access tokens at teardown when the upstream supports it without revoking the shared refresh grant. Otherwise accepted access tokens can remain usable upstream until their own expiry, bounded at issuance by `maxAccessTokenTtlSeconds` (300 s by default). | e2e *a token reused after its run ended is refused, on old and new sessions*; e2e *a token for a run the coordinator never started is refused*; unit *run lifecycle* (6 tests); unit *answers a queued request the moment its run ends* |
| T10 | A forged or edited run token | ES256 signatures checked by the gateway and again by the broker. `alg: none` and HS256 refused | e2e *rejects a forged, re-signed or edited token* (7 variants); unit *run token* (15 tests) |
| T11 | The gateway is misconfigured or confused | Upstream audience checks, and the broker's scope cap, hold on their own | negative-control tests against the opt-in second gateway (port 59002): passthrough, wrong target, and no rules at all. In the last case the destructive call still fails upstream with `insufficient_scope` |
| T12 | A run gets more scope than its profile allows | The broker caps scope at the run's maximum, refuses empty scope, and refuses an upstream response that widens it | unit *token exchange: what a run may reach*, including a property test over random allowed sets, targets and scopes (150 cases) |
| T13 | A refresh token is stolen, or a rotation race kills the connection | Refresh needs the broker's private key. One refresh at a time per connection | unit *refresh tokens stay in the broker*: 30 concurrent exchanges cause 6 refreshes, never 2 at once, with zero reuse detections |
| T14 | Someone forges "start run" or "end run" | Commands are JWTs signed by the coordinator, with their own `typ` and `aud`, valid once, for at most 2 minutes | unit *admin commands* (5 tests); e2e *a run token is not an admin credential* |
| T15 | One run uses another run's upstream token | Tokens are cached per run and never shared | unit *gives each run its own upstream token*; unit *revokes the run's upstream tokens … when the run ends* leaves the other run's token live |
| T16 | An agent's run token is used on a gateway route with no tool filter (GW-01) | The default stack has one listener and one route; the whole default config is checked, not a slice. The negative controls run in a separate opt-in container whose run-token audience and broker client identity are its own | e2e *the default deployment is exactly the agent-facing gateway* (4 tests); `run.sh` step 3 fails if anything answers on 59002; negative-control *a run token minted for the agent gateway is refused on every negative-control route*; *the broker ties each gateway identity to its own run-token audience* |
| T17 | An upstream token held by a component that saw it (a compromised gateway) is used after its run ended (GW-02) | An upstream that checks every token against its authorization server (RFC 7662, no cache) sees a successful revocation on the next request. If revocation is unavailable, would revoke the shared refresh grant, fails, or the upstream validates offline, an accepted token can remain usable until expiry. The broker refuses access tokens whose lifetime exceeds the configured `maxAccessTokenTtlSeconds` (300 s by default). | e2e *an upstream token that outlives its run is refused by the upstream server itself* (when revocation is supported); unit *the resource server sees revocation* (4 tests); unit *refuses a token that outlives the bound set for its upstream* |
| T18 | A token the broker minted is never revoked: it was replaced by an early refresh, or its revocation failed once (GW-03, GW-04) | Every token received is tracked until revoked or expired. `run.end` can be repeated and retries what is pending; its reply reports `failed`, `pending` and `pendingUntil` | unit *teardown accounts for every token* (3 tests); review proofs GW-03 and GW-04 |
| T19 | A connection is narrowed or removed, and active runs keep the access they had (GW-08) | Grants are versioned. Replacing one invalidates its cached tokens for every run synchronously, discards a refresh in flight, and revokes the old tokens | unit *a changed connection takes effect for active runs at once* (5 tests); review proof GW-08 |
| T20 | A provider's token response is malformed, or its error text carries request data into our logs (GW-05, GW-06) | A scope that is present must be a string. Audit details come from a fixed vocabulary: an HTTP status and, at most, a standard OAuth error code | unit *what the upstream token response may say* (3 tests); review proofs GW-05 and GW-06 |
| T21 | A slow or failing provider makes requests pile up, and an ended run's queued requests still spend provider calls (GW-09) | Per connection: identical requests share one refresh, the queue is bounded per run and in total, a request is refused if its turn does not come in time, and a run's queued requests are cancelled when it ends | unit *requests waiting on one connection* (5 tests); review proof GW-09 |
| T22 | A failed verification run publishes the secret that made it fail (GW-10) | `run.sh` prints container output only through `scripts/log-scan.ts`: scan first, categories and counts only, redacted tails, and no lines at all from a container with a finding | e2e *log scan* (4 tests) and *run.sh only prints container output through the scanner*; review proof GW-10 |

**The mutation check** is what makes this table trustworthy. `scripts/mutation-check.ts` removes one control, reruns the tests and expects a specific test to fail. It found two cases where one e2e test still passed, because a second independent check blocked the same attack: an ended run is stopped by the run registry *and* by the token source, and a just-expired token is stopped by strict verification *and* by the lifetime cap. Those mutations now remove both layers. P0-20 added a third such pair (a queued request of an ended run is cancelled when the run ends *and* checks again when its turn comes) and 17 mutations in all: the two controls the review found unmutated (the session key and query-string logging), and one or two for each fixed finding, including the three model-proxy ones.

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
| 1 | A route with **no `mcpAuthorization` rules allows every tool** | A missing or empty rule block is fail-open | Always one allow rule. Pinned by the negative-control test on the `/no-rules` route, which now runs in a separate opt-in gateway |
| 2 | Exchanged tokens are **cached** (8,192 entries, until they expire) | A run that ended keeps working until the cached upstream token expires. The mutation check confirms it | `cache.maxEntries: 0`. The broker caches per run instead |
| 3 | JWT expiry has a fixed **60 s leeway** (the `jsonwebtoken` default; no config field) | A run token is accepted by the gateway for 60 s after `exp` | The broker allows no leeway, so nothing upstream can be reached. Pinned by an e2e test |
| 4 | **MCP session ids are readable** base64 JSON unless `SESSION_KEY` is set. The gateway then tries to write a generated key into its own config file | Session ids disclose target names; the config mount must be writable | `SESSION_KEY` generated at runtime; config mounted read-only. Mutated: without the key the e2e test *session ids are opaque* fails |
| 5 | The access log prints the **path with its query string** | A token placed in a URL is logged. The log scan caught exactly this | `logging.fields` replaces `http.path` with `request.path`. Mutated: with the default field the e2e test *a token put in a query string never reaches the gateway's access log*, which reads the real log, fails |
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
| `tools/call` through the gateway, with a token exchange and an upstream introspection on every call | 2.7 ms | 4.1 ms |
| A refused `tools/call` (CEL deny, nothing upstream) | 0.4 ms | 0.5 ms |
| Baseline: one HTTP round trip to a container | 0.3 ms | 0.5 ms |

Before P0-20 the first row was 1.5 ms / 2.5 ms: the mock upstream server now asks the authorization server about every token, which is one more signed round trip per call. Three runs on the day gave a p50 of 2.7 to 3.1 ms and a p95 of 4.1 to 4.8 ms; the table is the last of them. The gateway container used about 20 MiB of memory; its image is 102 MB. Turning the gateway's token cache off and introspecting upstream therefore cost a few milliseconds per call together, which is negligible next to a model call.

### What the P0-14b review changed

The review found the primary route sound and ten faults around it. Each is fixed; the proofs it left skipped now run. The changes to what this ADR promises:

**The default deployment (GW-01).** The earlier spike started a second gateway listener that was wrong on purpose, in the same container, trusting the same run-token audience. An agent that could reach it could list tools outside its profile. Now:

- `gateway/config.yaml` and `docker-compose.yaml` are the default stack: one port, one listener, one route. A test checks the whole config file, and `run.sh` fails if anything answers on the old port.
- The negative controls are `spikes/gateway/negative-controls/`: a second container, started only by the test run after the default stack has passed. It has its own client key at the broker, which the broker knows only when the overlay hands it over, and its own run-token audience. A run token minted for the agent gateway gets 401 there, and the broker refuses to exchange it for that client. The reverse holds too.
- Not built: an agent network. The tests reach both gateways through loopback ports, so "an agent cannot route to the control plane" is still the egress proxy's job (Not verified, first row).

**Revocation, and the bound when it cannot be immediate (GW-02).** Before, "revoked at teardown" was true at the authorization server and invisible to the resource server, which trusted any signed, unexpired token. The stated bound is now:

| The upstream resource server… | A run's token stops working… |
| --- | --- |
| validates online (introspection, as the mock servers now do, with no cache) | on the first request after `run.end` returns with `pending: 0`. A request already in flight finishes |
| validates offline (signature and `exp` only) | when the token expires. The broker refuses any upstream token whose lifetime exceeds `maxAccessTokenTtlSeconds` for that upstream (default 300 s; 120 s in the spike), so that is the bound, and raising it is a per-upstream decision |
| either, while revocation is failing (provider down) | when revocation succeeds on a repeated `run.end`, or at expiry, whichever is first. `run.end` reports `failed`, `pending` and `pendingUntil` |

In all three cases the broker itself stops issuing for the run the moment `run.end` arrives, before any revocation is attempted. If the authorization server cannot be reached for introspection, the resource server refuses the token.

**Teardown is complete and repeatable (GW-03, GW-04).** The broker used to revoke only the token it last cached. A token replaced by an early refresh, or one whose revocation failed once, was forgotten while still live. Every token received is now tracked until revoked or expired. A token replaced while the run lives is not revoked early, because a request may still be using it; it is revoked at teardown if it has not expired. The coordinator must repeat `run.end` while `failed` is above zero.

**A connection change is immediate (GW-08).** `broker.connect` with a narrower grant, and the new `broker.disconnect`, take effect when they are called: cached tokens of the old grant are dropped for every run before anything is awaited, a refresh in flight is discarded when it returns (and its rotated refresh token is not written over the new grant), and the dropped tokens are revoked. The old refresh token is forgotten, not revoked upstream: on some providers revoking one refresh token ends the whole grant, which could include the grant just stored. The vault must only be written through the broker; a write behind its back is not seen.

**Preflight means what it says (GW-07).** `run.start` carried resource URIs only, so a profile needing a scope its connection lacked started and then failed on its first exchange. The signed command now carries `{ resource, scopes }` per connection (a contract change: the old shape is refused), and such a run is refused with `insufficient_scope` and the missing scopes.

**Provider responses are not trusted for shape or text (GW-05, GW-06).** A `scope` that is present and not a string is refused, as is a token that outlives the bound. A refused token is revoked, not just dropped. Provider error strings no longer reach the audit trail.

**The refresh queue is bounded (GW-09).** One refresh at a time per connection is still the rule (T13). Around it: identical requests of a run share one refresh; at most 8 requests per run and 64 in total may wait on a connection; a request waits at most `maxQueueWaitMs` (default 5 s, the provider timeout) and is then refused without being sent; a run's waiting requests are answered the moment it ends. A refresh that has started is deliberately not cancelled when its run ends, and is not cut short by the time it spent waiting: abandoning a refresh halfway can lose the rotated refresh token and strand the connection. Its token is revoked when it arrives. So the worst case for a caller is the queue wait plus one provider timeout.

**Diagnostics cannot leak (GW-10).** `run.sh` no longer prints raw container logs on failure. See T22.

## Decision

**GO WITH CONDITIONS:** adopt agentgateway (open source) as the MCP gateway and build the credential broker ourselves, as `packages/broker` begins to.

Conditions:

1. **Pin the gateway by digest and rerun this spike's tests on every upgrade.** Several controls rest on behaviour read from source, not documented guarantees: allow-rule semantics, per-target `condition`, the 60 s leeway, cache behaviour. `spikes/gateway/run.sh` becomes a required CI job for any gateway version bump.
2. **Generate the gateway config; never hand-write it.** A generator plus a lint must enforce: exactly the listeners and routes the deployment needs and no others, an allow rule on every MCP route, `jwtAuth` in `strict` mode with one audience, `cache.maxEntries: 0`, no `passthrough`, `failureMode: failClosed`, a `condition` on every target, `SESSION_KEY` set, admin UI off, query strings out of the log. The e2e test *has one port, one listener and one route, with every control on and nothing else* is the lint's first version. Deliberately broken routes for testing never share a container, an audience or a client identity with a real one.
3. **The broker stays the authority.** It must never trust that the gateway checked something. Every check in `exchangeToken` is the broker's own, and that property is tested.
4. **Close the gaps in "Not verified"** that matter before a real credential is used: TLS on every hop, durable run registry and vault, and the egress proxy that keeps the run token out of the sandbox.
5. **Know each upstream's revocation bound before connecting it.** For every upstream, record whether its resource server validates online or offline and set `maxAccessTokenTtlSeconds` to match. An upstream that validates offline and issues long tokens (question 4 below) is connected only with that bound written down and accepted.

## Consequences

What this commits us to:

- We own a token service. It is small (about 2,300 lines with comments after P0-20, 1,850 before), but it is security-critical. It has had the cross-vendor review the plan schedules (P0-14b). The fixes made in response (P0-20) were written by the same vendor's model as the original and have not had a second cross-vendor pass.
- The coordinator must tell the broker when a run starts and when it ends. Both are effects in the core engine's outbox. `run.start` happens before the sandbox starts and doubles as the connection preflight; it names each connection the run needs with its scopes (`requiredConnections(allowed)` builds that list from the run token's claim). `run.end` must be delivered even if the coordinator crashes mid-run, and repeated while its reply has `failed` above zero: the broker keeps the unrevoked tokens and retries them on each call. A reply with `pending` above zero and `failed` at zero means the rest cannot be revoked and ends at `pendingUntil`.
- Connections are changed only through the broker (`connect`, `disconnect`), never by writing the vault directly.
- An upstream resource server is expected to check revocation online. Where it cannot, the per-upstream token lifetime bound is the guarantee, and it is enforced by the broker.
- A gateway upgrade is a security change, not a routine dependency bump.

Proposed changes to the architecture plan (for the lead to make):

- **§5.6, "may be enterprise-only":** resolved. The open-source gateway has an RFC 8693 client since v1.4.0. The token service is enterprise-only, which is why the broker is ours.
- **§5.6, run token claims:** `act` should be an object, `act: { sub: "bot:<team>" }`, as RFC 8693 §4.1 defines it. "Allowed servers and tools, and maximum scopes" becomes one claim: `allowed: { "<server>": { resource, tools, scopes } }`, keyed by the gateway target name.
- **§5.7 and the TaskProfile schema (P0-01):** an MCP server name must match `^[a-z][a-z0-9-]{0,62}$`. agentgateway joins target and tool with `_`, so a `_` in a server name would make `<server>_<tool>` ambiguous. Agents see tools as `<server>_<tool>`.
- **§5.6, expiry:** a run token is dead for upstream purposes at `exp` exactly, although the gateway itself accepts it for 60 s more.
- **§5.6, "everything is revoked at teardown":** the broker revokes every upstream token it received for the run where the upstream supports RFC 7009, and reports what it could not. That takes effect at the resource server at once only if the resource server validates online. Otherwise, and where the upstream has no revocation endpoint, the bound is the upstream token's lifetime, which the broker caps per upstream (300 s by default). The token never leaves the gateway and the broker either way.
- **§5.6, run start:** the start command to the broker carries the required scopes per upstream server, so preflight can refuse a profile its connections cannot serve.

## Not verified

| What | Why not | Would it change the decision? |
| --- | --- | --- |
| **Keeping the run token out of the sandbox.** The egress proxy that attaches it (§5.6) is not built. The tests hold the run token directly | Out of scope for P0-08 | No. The tests show the stronger property: an agent that *does* hold its run token can still do only what its profile allows, and cannot obtain an upstream credential |
| **TLS and mTLS.** Every hop in the spike is plain HTTP on a private Docker network | Kept the spike small | No, but required before real credentials |
| **A real agent harness** (Claude Code, Codex) as the MCP client | No live agent runs in Phase 0. Covered by the official MCP TypeScript SDK client and raw JSON-RPC | Possibly: a harness could handle `<server>_<tool>` names or the 400 on refused calls badly. Check in Phase 1 |
| **Real upstream authorization servers** (GitHub, Linear, Sentry, Okta) | No real credentials in Phase 0 | Details, not direction. Some issue tokens that cannot be shortened or revoked. Per provider, unknown: whether its resource server validates online, whether it offers introspection or revocation at all, and whether revoking an access token also ends the refresh token (RFC 7009 allows it), which would end a shared bot connection at the first `run.end` |
| **Introspection load and caching.** The mock resource servers introspect every request with no cache. A real one may cache for seconds | Not ours to configure | No. A cache of *n* seconds makes the online bound *n* seconds |
| **An agent network.** The negative-control gateway is opt-in and useless with an agent's token, but nothing in the spike stops a process from routing to the broker or the upstream servers | Belongs to the sandbox and egress work (P0-06, P0-07) | No |
| **A grant written to the vault behind the broker's back** is not noticed: cached tokens of the old grant stay usable until they expire | The broker owns grant versions in memory | No. The vault's real backend must be reachable only through the broker |
| **Unbounded bookkeeping.** Ended run ids, run tombstones and the replay caches are not reclaimed by time (the review's evidence limits) | Not a finding; needs the durable registry | No |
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
4. **Upstream tokens that live too long.** A GitHub App installation token lives an hour; some Sentry tokens never expire. The broker cannot shorten them. Since P0-20 it refuses them unless that upstream's `maxAccessTokenTtlSeconds` is raised on purpose, so the question is now explicit per upstream: accept the longer bound (if the resource server validates online, or relying on the token never leaving the gateway), or proxy such upstreams so the token is not even sent by the gateway. A token with no expiry at all is always refused.
5. **Where do the run registry and vault live?** Probably a projection in the core engine's store and the secret backends of §5.6. Phase 1.
6. **Upstream contributions worth making:** a configurable JWT leeway, and a default-deny switch for `mcpAuthorization`.
7. **Should the gateway-to-broker hop also use mTLS?** `private_key_jwt` authenticates the gateway; mTLS would also protect the run token in transit and bind it to the connection.

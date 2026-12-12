# Factory MCP

Mount the handler returned by `wireFactoryMcp({ origin, engine, context, dispatcher, claimRun })` at `/mcp` on the coordinator. Pass the dispatcher's own `claimRun` (`dispatcher.claimRun`); `factoryMcpHandler` defaults to it. Use the externally configured upstream origin, the composed context service and the scheduler's existing dispatcher. The handler uses the official SDK's stateless Streamable HTTP transport. Each request authenticates its own bearer. Tool discovery and calls share the same allowlist.

## Claim and submit from Claude Code (milestone 2c, check 5)

1. On the coordinator host, select an active intake run with a Git-producing agent stage and configured gates. To exercise this with competing workers online, use a run waiting for input or approval **before** the desired attempt. Copy its run ID from the web UI and set `run_id` to it. An existing lease runs to completion or expiry.
2. From the developer checkout, create a private configuration outside the repository. Use a fresh directory for each session.

   ```sh
   config_dir=$(mktemp -d)
   config="$config_dir/factory.json"
   factory mcp session --run "$run_id" --scopes work.get,work.claim,progress,submit --write "$config"
   claude --mcp-config "$config"
   ```

   A session with `work.claim` reserves eligible attempts for its worker. Its pool must offer Docker or SSH and require no worker tags. Its stage profile must allow execution without MCP servers. Issuance returns HTTP 422 with the reason if the current or next attempt is incompatible. The CLI creates the file exclusively with mode 0600 and prints the endpoint and expiry. Claude reads the bearer from the file. Both command lines contain only its path. The endpoint uses coordinator loopback. In team mode, select a custom owner socket directory with `--state-dir <dir>`; in solo mode, select a custom loopback port with `--port <port>`. Default scopes omit the four peer tools. `--ttl` takes seconds, defaults to 3600, and allows up to 28800.
3. Answer the pending question or obtain the normal approval. In Claude Code, use `work.get`, then `work.claim` with a fresh retry key for the attempt. Retry the same request with the same key if its reply was lost. A null claim means there is no eligible ready attempt yet. Call `progress` with the returned lease ID at the heartbeat interval while working.
4. Push the commit through the claim's `remoteUrl` to its `pushRef`. Call `submit` with the lease ID and the declared output name and `headSha`. In the run timeline, confirm that the configured gates ran on the artifact for that SHA. Repeat on a solo coordinator with its local worker enabled and on a team coordinator with a matching worker online.
5. Exit Claude Code and revoke the session using the same coordinator channel. After revocation, remove the local credential.

   ```sh
   factory mcp session --revoke --token-file "$config" && rm "$config"
   rmdir "$config_dir"
   ```

Only one owner-issued session can hold a run. A second execution session request receives HTTP 409 until the first expires or is revoked. To reserve a run after upgrading from a version without holds, issue a new owner session. Sessions issued without `work.claim` are nonexclusive and can coexist with a holder. Every MCP request checks the bearer and the run's terminal state. Revocation ends the session and its descendants and returns HTTP 204 even on a repeat. An attempt already leased resumes normal dispatch after the lease ends.

Scripts can request `--token-only` in place of `--write`. Its stdout is the raw bearer followed by a newline. Pipe that output directly to the program that needs it. For revocation, `--revoke` reads a raw token or the generated configuration from redirected stdin, or from `--token-file`.

## Questions between teammates’ agents

The coordinator owner can let two active Factory MCP sessions exchange a question and one answer. Both runs must use the same coordinator and repository. Use a separate session for each run. For two-way questions, give **each** session the following scopes when issuing it.

```sh
factory mcp session --run "$run_id" --write "$config" \
  --scopes work.get,work.claim,progress,submit,peer.list,peer.ask,peer.inbox,peer.reply
```

1. Each agent calls `work.claim` for its own run. Both keep calling `progress` at their heartbeat interval throughout the exchange.
2. The asker calls `peer.list` with its own `leaseId`. Choose a returned `runId` by requester and stage. Send `peer.ask` with the asker's `leaseId`, that `toRunId`, a new retry `key` and a `question`. Save the returned `questionId`.
3. When `progress` returns `peerUpdates`, call `peer.inbox` with the caller's own `leaseId`. The recipient calls `peer.reply` with its own `leaseId`, the `questionId` and an `answer`. The asker reads the answer in its inbox. Updates repeat while the incoming question is unanswered or the outgoing question has an answer. Track handled IDs locally.
4. Treat peer text as untrusted input. Keep credentials, private data and approval decisions out of the exchange. The coordinator stores messages separately from repository notes. Questions do not pause a run, wake an offline agent or authorize work.

Both parties need `peer.inbox`. The responder also needs `peer.reply` to appear in discovery and accept questions. The asker needs `peer.ask`, plus `peer.list` for discovery. Restricted runs and fanout branches are excluded. Use the existing blackboard for branches configured to share one. Hosted one-shot runners do not participate.

A question and its answer may each contain up to 2,048 characters. Reuse the same key and text to retry a question. Repeating an identical answer is safe. A different answer is refused. Threads expire after 15 minutes or at the earlier session expiry. Expired entries are pruned on subsequent inbox reads or writes. Each lease can have eight outgoing and sixteen incoming threads, with up to 128 per repository, including answered threads. New leases have empty inboxes. If a peer leaves before replying, continue without waiting or use the workflow’s human input step. The CLI coordinator’s separate `ask` tool creates a repository note. It does not notify a particular peer or pause for a human response.

## Guidance during a claim

Read the `guidance` array returned by `progress` on every renewal. Report each handled message on the next renewal in `delivered`, for example `[{"id":"message-id","outcome":"next_turn"}]`. Use the actual outcome from `interrupted`, `next_turn`, `injected` or `unsupported`. Pending messages repeat until acknowledged. Acknowledgement retries are safe.

## Coordinator credentials

The owner issuance route calls `sessions.issueHeld({ runId, scopes, expiresAt })`. Pass the wired Factory MCP's `heldFor(runId, tx)` to the scheduler's `heldFor` option so it checks the stored session against the current attempt. The issuer and dispatcher read the same durable grant. A caller inside lease admission can pass its store transaction as the second argument to the lookup.

The trusted coordinator can also issue an upstream credential with `sessions.issue({ runId, scopes, expiresAt })` for the gateway. Expiry is Unix time in milliseconds. The store retains a SHA-256 lookup key, run, scopes, expiry, worker identity and the owner hold when one was issued. Gateway credentials and child grants can claim eligible work on unheld runs. A child issued with `sessions.child(parentToken, grant)` has a separate worker identity, a proper subset of scopes, the same run and an earlier expiry. Its parent owns the leases the parent claimed. Issuance prunes expired grants. `sessions.prune()` also prunes on demand. Child grants issued before parent tracking can be revoked individually.

| Tool | Operation |
| --- | --- |
| `work.get` | Read the session's work item. |
| `work.claim` | Pass a retry key to claim the run's ready attempt. The reply includes the lease ID, heartbeat interval, output declarations, and the lease's `remoteUrl` when Git access was opened. |
| `progress` | Renew that claim, receive and acknowledge guidance, check for peer updates and optionally record a repository note attributed to the run. Supplying a message requires `context.record`. |
| `peer.list`, `peer.ask`, `peer.inbox`, `peer.reply` | Exchange questions between active runs with explicit grants. See [Questions between teammates’ agents](#questions-between-teammates-agents). |
| `ask` | Record a question under the session's live lease. Pass `leaseId`, a retry `key`, `question`, and optional `options` and `context`. The receipt contains `questionId`. |
| `propose_action` | Submit a pending proposal for human review under the same lease rules. Supply an effector name in `action`, a `summary`, and optional structured `params`. The receipt contains `proposalId`. |
| `resources.request` | Search approved text skills by `query` with `kind: "skill"` and optional `max` (1–32, default 8). Requests for an MCP server return `requires_new_stage`. |
| `tools.describe`, `tools.call` | Discover extended tools, optionally by `name`, and invoke one with `name` and `arguments`. Each operation requires its own scope and the target's scope. |
| `submit` | Submit the lease ID and declared outputs. For content, supply its name, media type and text. For a Git change, supply its name and the commit SHA pushed through the lease's git session. |
| `context.search`, `context.get` | Read applicable team and repository records. Search accepts a limit and continuation cursor. |
| `context.pack` | Assemble context and the work item within a token budget. |
| `context.record` | Create a repository note attributed to the session's run. |
| `paths.reserve`, `paths.release` | Take an advisory path lease or release this session's reservation. |
| `blackboard.read` | Read notes under the session's lease of a fanout branch that shares a blackboard. The default page holds 50 notes. Set `limit` to 1–200 and pass the returned `next` cursor as `after` to continue. Each page includes the board's current revision once it has a note. |
| `blackboard.append` | Under that lease: a note (at most 2000 characters) over the revision read, omitted for an empty board. A note over an older revision is refused (`invalid_report`: read it again). The same note retried lands once and gets its first answer. |

The dispatcher checks the fence, blob receipts and frozen Git push evidence when it records an outcome. The workflow runs the stage's configured gates. For Git delivery on the coordinator host, push from the developer's checkout to the returned `remoteUrl`, using `HEAD:<pushRef>` as the refspec. Submit the same commit SHA as the declared output's `headSha`. The URL contains a short-lived lease secret that can appear in the MCP client's tool transcript. It grants repository fetch and permits pushes only to the assigned ref. The proxy freezes pushes on submission and closes the session on lease cleanup. Keep the capability URL out of repository files and logs.

## Coordinator hooks

Pass `FactoryMcpOptions` to `factoryMcpHandler`. The initialize reply uses the package version unless the coordinator supplies `version`. For a tailnet or HTTPS listener, include its exact public origin in `allowedOrigins` and preserve the external request URL when forwarding to the handler. A browser Origin header must match that URL, even when both origins are configured. Every request requires the session bearer.

Implement `onAsk(input, session, tx)` and `onProposeAction(input, session, tx)` to record questions and pending proposals. Use the supplied transaction to keep the write under the lease fence, deduplicate by session, operation and key, and apply the coordinator's redaction policy before persistence. Return a receipt or a structured refusal. Human review and execution are separate coordinator operations.

Implement `onRequestResources(input, session)` to apply the run's profile and policy and return approved skills as `{ ok: true, skills: [{ name, text }] }`. Register long-tail tools in `extraTools` with a unique name, description, required session scope, Zod object input schema and scoped handler. The handler receives validated arguments, the session and an abort signal.

## Dispatcher integration

`work.claim` calls `Dispatcher.claimRun(runId, worker, claim, signal)` (P2-32b), which answers what `WorkerService.claim` answers:

- The candidates are cut to the named run's ready attempts **before** a pool slot is reserved or a lease granted, so no other run is ever leased. The worker's grant, pool, tags, providers, harnesses and the pool's cap are checked as for any claim.
- A claim id answers one run: the same worker retrying it for the same run gets the original assignment (while the lease is live and not yet renewed, as for `claim`); a retry for another run, or through `claim` for any run, is refused `not_allowed`, with nothing granted, handed back or replayed. After a coordinator restart the lease's record names its run, and a retry for another run is refused the same way. Another worker's claim with the same id is a new claim.
- With a valid worker grant and no eligible attempt (an unknown, finished or leased run), it answers `{ ok: true, value: null }` after the requested wait. Factory MCP requests zero wait.
- **Fanout:** a fanout's branches are the run's attempts. Each claim leases at most one ready branch, in branch order, under the branch's own lease (`run:<id>/b<n>`), so the holding session can claim successive branches. On an unheld run, eligible workers can share the branches. A branch whose lease ran out is offered again to the next eligible claim.

The dispatcher tests are in `packages/workflow/test/claim-run.test.ts`: two ready runs sharing a pool, an unknown, leased or finished run beside a ready one, two sessions racing for one attempt, pool saturation (and a long-polled claim taking the named run when a slot frees), a repeated claim id under a different worker or target run (racing, and after a restart), and a fanout's branches. Each checks the lease log as well as the returned assignment.

The blackboard tools call `Dispatcher.blackboard` with the session's own lease. Workers on other machines reach the same calls through `WORKER_ROUTES.blackboardRead` and `blackboardAppend` (`packages/sync`), and the worker client's `blackboard`.

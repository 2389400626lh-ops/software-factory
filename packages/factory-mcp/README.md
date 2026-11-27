# Factory MCP

Mount the handler returned by `wireFactoryMcp({ origin, engine, context, dispatcher, claimRun })` at `/mcp` on the coordinator. Pass the dispatcher's own `claimRun` (`dispatcher.claimRun`); `factoryMcpHandler` defaults to it. Use the externally configured upstream origin, the composed context service and the scheduler's existing dispatcher. The handler uses the official SDK's stateless Streamable HTTP transport. Each request authenticates its own bearer. Tool discovery and calls share the same allowlist.

Run the session command on the coordinator host with the active run ID.

```sh
factory mcp session --run r_example --scopes work.get,work.claim,progress,submit --ttl 3600
```

Paste the printed command into the shell to configure your MCP client. It contains the loopback endpoint and the session bearer. Scope defaults to all tools. The TTL is in seconds, defaults to one hour and can be up to eight hours. In team mode the CLI uses the owner socket under the factory state directory (select it with `--state-dir`). In solo mode it uses loopback (select a custom port with `--port`).

Issue an upstream credential with `sessions.issue({ runId, scopes, expiresAt })` on the trusted coordinator. Expiry is Unix time in milliseconds. Give the gateway the scoped Factory bearer through its upstream credential path. The session store retains a SHA-256 lookup key, run, allowed tools, expiry and independent worker identity. A child issued with `sessions.child(parentToken, grant)` needs the same run, a proper subset of scopes and an earlier expiry. Each child has its own worker identity. It cannot renew, submit or use the blackboard under its parent's claim. It can claim a ready attempt when its scopes allow that.

Issuing a session removes expired grants, and `sessions.prune()` performs the same cleanup on demand. `sessions.revoke(token)` invalidates the bearer and descendants issued under it. Previously issued child grants predate parent tracking and can be revoked individually.

| Tool | Operation |
| --- | --- |
| `work.get` | Read the session's work item. |
| `work.claim` | Pass a retry key to claim the run's ready attempt. The reply includes the lease ID, heartbeat interval, output declarations, and the lease's `remoteUrl` when Git access was opened. |
| `progress` | Renew that claim and optionally record a repository note attributed to the run. Supplying a message requires `context.record`. |
| `submit` | Submit the lease ID and declared outputs. For content, supply its name, media type and text. For a Git change, supply its name and the commit SHA pushed through the lease's git session. |
| `context.search`, `context.get` | Read applicable team and repository records. Search accepts a limit and continuation cursor. |
| `context.pack` | Assemble context and the work item within a token budget. |
| `context.record` | Create a repository note attributed to the session's run. |
| `paths.reserve`, `paths.release` | Take an advisory path lease or release this session's reservation. |
| `blackboard.read` | Read notes under the session's lease of a fanout branch that shares a blackboard. The default page holds 50 notes. Set `limit` to 1–200 and pass the returned `next` cursor as `after` to continue. Each page includes the board's current revision once it has a note. |
| `blackboard.append` | Under that lease: a note (at most 2000 characters) over the revision read, omitted for an empty board. A note over an older revision is refused (`invalid_report`: read it again). The same note retried lands once and gets its first answer. |

The dispatcher checks the fence, blob receipts and frozen Git push evidence when it records an outcome. The workflow runs the stage's configured gates. For Git delivery on the coordinator host, push from the developer's checkout to the returned `remoteUrl`, using `HEAD:<pushRef>` as the refspec. Submit the same commit SHA as the declared output's `headSha`. The URL contains a short-lived lease secret that can appear in the MCP client's tool transcript. It grants repository fetch and permits pushes only to the assigned ref. The proxy freezes pushes on submission and closes the session on lease cleanup. Keep the capability URL out of repository files and logs.

## Dispatcher integration

`work.claim` calls `Dispatcher.claimRun(runId, worker, claim, signal)` (P2-32b), which answers what `WorkerService.claim` answers:

- The candidates are cut to the named run's ready attempts **before** a pool slot is reserved or a lease granted, so no other run is ever leased. The worker's grant, pool, tags, providers, harnesses and the pool's cap are checked as for any claim.
- A claim id answers one run: the same worker retrying it for the same run gets the original assignment (while the lease is live and not yet renewed, as for `claim`); a retry for another run, or through `claim` for any run, is refused `not_allowed`, with nothing granted, handed back or replayed. After a coordinator restart the lease's record names its run, and a retry for another run is refused the same way. Another worker's claim with the same id is a new claim.
- With a valid worker grant and no eligible attempt (an unknown, finished or leased run), it answers `{ ok: true, value: null }` after the requested wait. Factory MCP requests zero wait.
- **Fanout:** a fanout's branches are the run's attempts. Each claim leases at most one ready branch, in branch order, under the branch's own lease (`run:<id>/b<n>`), so sessions bound to one run share its branches out. A branch whose lease ran out is offered again to the next claim for the run.

The dispatcher tests are in `packages/workflow/test/claim-run.test.ts`: two ready runs sharing a pool, an unknown, leased or finished run beside a ready one, two sessions racing for one attempt, pool saturation (and a long-polled claim taking the named run when a slot frees), a repeated claim id under a different worker or target run (racing, and after a restart), and a fanout's branches. Each checks the lease log as well as the returned assignment.

The blackboard tools call `Dispatcher.blackboard` with the session's own lease. Workers on other machines reach the same calls through `WORKER_ROUTES.blackboardRead` and `blackboardAppend` (`packages/sync`), and the worker client's `blackboard`.

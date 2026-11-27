# Factory MCP

Mount the handler returned by `wireFactoryMcp({ origin, engine, context, dispatcher, claimRun })` at `/mcp` on the coordinator. Pass the dispatcher's own `claimRun` (`dispatcher.claimRun`); `factoryMcpHandler` defaults to it. Use the externally configured upstream origin, the composed context service and the scheduler's existing dispatcher. The handler uses the official SDK's stateless Streamable HTTP transport. Each request authenticates its own bearer. Tool discovery and calls share the same allowlist.

Issue an upstream credential with `sessions.issue({ runId, scopes, expiresAt })` on the trusted coordinator. Expiry is Unix time in milliseconds. Give the gateway the scoped Factory bearer through its upstream credential path. The session store retains a SHA-256 lookup key, run, allowed tools, expiry and independent worker identity. A child issued with `sessions.child(parentToken, grant)` needs the same run, a proper subset of scopes and an earlier expiry.

| Tool | Operation |
| --- | --- |
| `work.get` | Read the session's work item. |
| `work.claim` | Pass a retry key to claim the run's ready attempt. The reply includes the lease ID, heartbeat interval and output declarations. |
| `progress` | Renew that claim and optionally record a run-attributed progress note. |
| `submit` | Submit the lease ID and declared outputs. For content, supply its name, media type and text. For a Git change, supply its name and the commit SHA pushed through the lease's git session. |
| `context.search`, `context.get` | Read applicable team and repository records. Search accepts a limit and continuation cursor. |
| `context.pack` | Assemble context and the work item within a token budget. |
| `context.record` | Create a repository note attributed to the session's run. |
| `paths.reserve`, `paths.release` | Take an advisory path lease or release this session's reservation. |
| `blackboard.read` | Under the session's lease of a fanout branch that shares a blackboard: the run's notes and its revision. |
| `blackboard.append` | Under that lease: a note (at most 2000 characters) over the revision read, omitted for an empty board. A note over an older revision is refused (`invalid_report`: read it again). The same note retried lands once and gets its first answer. |

The dispatcher checks the fence, blob receipts and frozen Git push evidence when it records an outcome. The workflow runs the stage's configured gates. For Git delivery the developer's checkout needs access to the lease's git proxy through the host transport. The MCP claim response carries the push ref and excludes the proxy credential.

## Dispatcher integration

`work.claim` calls `Dispatcher.claimRun(runId, worker, claim, signal)` (P2-32b), which answers what `WorkerService.claim` answers:

- The candidates are cut to the named run's ready attempts **before** a pool slot is reserved or a lease granted, so no other run is ever leased. The worker's grant, pool, tags, providers, harnesses and the pool's cap are checked as for any claim.
- A claim id answers one run: the same worker retrying it for the same run gets the original assignment (while the lease is live and not yet renewed, as for `claim`); a retry for another run, or through `claim` for any run, is refused `not_allowed`, with nothing granted, handed back or replayed. After a coordinator restart the lease's record names its run, and a retry for another run is refused the same way. Another worker's claim with the same id is a new claim.
- With a valid worker grant and no eligible attempt (an unknown, finished or leased run), it answers `{ ok: true, value: null }` after the requested wait. Factory MCP requests zero wait.
- **Fanout:** a fanout's branches are the run's attempts. Each claim leases at most one ready branch, in branch order, under the branch's own lease (`run:<id>/b<n>`), so sessions bound to one run share its branches out. A branch whose lease ran out is offered again to the next claim for the run.

The dispatcher tests are in `packages/workflow/test/claim-run.test.ts`: two ready runs sharing a pool, an unknown, leased or finished run beside a ready one, two sessions racing for one attempt, pool saturation (and a long-polled claim taking the named run when a slot frees), a repeated claim id under a different worker or target run (racing, and after a restart), and a fanout's branches. Each checks the lease log as well as the returned assignment.

The blackboard tools call `Dispatcher.blackboard` with the session's own lease. Workers on other machines reach the same calls through `WORKER_ROUTES.blackboardRead` and `blackboardAppend` (`packages/sync`), and the worker client's `blackboard`.

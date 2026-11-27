# Factory MCP

Mount the handler returned by `wireFactoryMcp({ origin, engine, context, dispatcher, claimRun })` at `/mcp` on the coordinator. Use the externally configured upstream origin, the composed context service and the scheduler's existing dispatcher. The handler uses the official SDK's stateless Streamable HTTP transport. Each request authenticates its own bearer. Tool discovery and calls share the same allowlist.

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

The dispatcher checks the fence, blob receipts and frozen Git push evidence when it records an outcome. The workflow runs the stage's configured gates. For Git delivery the developer's checkout needs access to the lease's git proxy through the host transport. The MCP claim response carries the push ref and excludes the proxy credential.

## Dispatcher integration

Supply `claimRun(runId, worker, claim, signal)` with the return type of `WorkerService.claim`. Restrict the candidates to the named run's ready attempts **before reserving a pool slot or granting a lease**. Preserve worker grant, pool and capacity checks, claim replay and stale-fence handling. With a valid worker grant and no eligible attempt (including an unknown run), return `{ ok: true, value: null }` after the requested wait. Factory MCP requests zero wait.

Dispatcher integration tests should cover two ready runs sharing a pool, an unknown or unready run beside a ready one, two sessions racing for one attempt, pool saturation, and a repeated claim ID under a different worker or target run. A replay can only return the original assignment for the same worker and target. Check the lease log as well as the returned assignment.

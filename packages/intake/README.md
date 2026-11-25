# @agentrail/intake

The local PR poller watches open pull requests on one GitHub host. It passes the repository, PR number and observed head SHA to an injected `VerifyPullRequest`. The verifier matches sources, evaluates admission and runs gates.

`createPoller(options)` accepts a GitHub connection, repository slugs, a private cursor path, the verifier, an event source with `hasRun` and idempotent `append`, and an error reporter. The cursor file's parent directory must already exist. Use one poller per cursor. In `factory up`, the SQLite store's exclusive lock enforces this.

- Call `poll()` for one scan. The CLI scans immediately and then every 30 seconds. Each page has its own ETag and cached PR observations. A 304 reuses that page and still checks subsequent pages.
- Verification runs in the background. Two PRs can run concurrently by default. For a busy PR, only the newest pending observation is retained. A head, base ref, base SHA or observed PR metadata change queues verification. Infrastructure failures retain a diagnostic and retry with exponential backoff for up to three attempts per version.
- Rate limits pause requests across all configured repos on the connection. Waits are capped at one hour. The cursor retains reset deadlines, page observations, verification progress and retries across restarts. An interrupted verification is eligible for replay.
- A PR disappearing from a complete listing triggers a detail read for a known verify-only run. A confirmed merge or closure appends a catalog `change.resolved` event with the final head and artifact hash. The sink's receipt key covers retries across the append-to-cursor-write window.
- `rerun(runId, gates)` addresses an open PR through its shared verify run ID. An empty gate list reruns every gate. Accepted work runs in the background. A busy verifier returns a retryable refusal. `close()` cancels requests and waits for in-flight work before the caller closes the store.

Run the poller and CLI integration tests from the repository root.

```sh
source ~/.nvm/nvm.sh && nvm use
bunx vitest run packages/intake
bun test packages/intake
```

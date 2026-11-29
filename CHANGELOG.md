# Changelog

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased (0.2.0)

### Added

- Run one coordinator with workers on peer machines. Maintainers and admins can browse a read-only replica on their own machine, even when offline. The replica banner shows how stale the copy is.
- Add people to a team directory, assign roles and groups, and bind provider identities. Use role-based and CODEOWNERS approvals with separation of duties across channels.
- Start work from Slack commands, Linear assignments, Sentry alerts and PagerDuty incidents. Send Slack approval cards, mobile web push and signed outbound webhooks. Receive push intake directly or through the webhook relay.
- Keep upstream credentials at the coordinator. Give attempts scoped access through the git, model and MCP gateways. Connect MCP servers through OAuth, and use the coordinator's local Factory MCP endpoint to bring work from your own agent into the same verification gates.
- Use fanout to select among parallel attempts or integrate partitioned changes and rerun gates. Spawn child work with dependencies. OpenCode and Pi have recorded-run coverage.
- Give agents scoped context packs and intent briefings, and reserve paths for concurrent work. Resolve locked task profiles from a git catalog at the coordinator.
- Set team policy floors and enforce workflow, repository and group budgets at admission. A team-wide cap is optional. Filter Insights by group to see acceptance and cost trends.
- Open a preview while an attempt is live. Join a running session to watch it and send guidance.
- Read the weekly findings report in the Inbox. It looks for recurring problems in the run ledger, such as flaky tests and repeated gate failures.

### Changed

- The coordinator keeps a commit journal and resumes pending work on restart. Worker leases have a hard cap, and leases holding path reservations end at the last confirmed reservation deadline. Ambiguous external effects can block as `outcome_unknown`. Review the named effect before retrying it individually. Bulk Retry skips those runs.
- In team mode, override rights come from the directory's permissions. Requesters withdraw their own requests. Approvers send review guidance through GitHub. Team initialization requires the owner's numeric GitHub account ID. Infrastructure waits belong to the directory owner.
- Local ledger and replay tools read the bound store directly. `factory findings` and `factory replay` refuse a store held by a running coordinator.
- A missing or damaged model lease ledger stops remote model tokens until the ledger is recovered. A saved proxy port in use elsewhere blocks startup while live tokens still depend on it.
- Browser-based MCP sign-in runs on the coordinator host. Use device flow from another machine when available. An MCP run needs a Docker-capable pool and worker, waits when preflight cannot reach the gateway, and loses its current MCP session if the coordinator restarts. A worker offering MCP also needs OpenSSL.
- Factory MCP sessions are loopback-only. A session with `work.claim` holds its run, and a finished run's session token is refused. Use `factory mcp session --run <id> --write <path>` to create a private client configuration.
- Intake rejects forged deliveries and refuses shared signing secrets at startup. Linear polling overlaps by five minutes. New webhook destinations start at the head of the log. Failed webhook deliveries retry with capped backoff for a day, then dead-letter. Slack account linking asks for a second confirmation. A tap refused during shutdown can be redelivered.
- Startup sweeps pending work before accepting input. Shutdown stops mutations before draining.
- Fanout rejects overlapping partitions at compile time. Human selection keeps one branch. Fanout records merge statistics and reports them as unknown when the diff exceeds 1 MiB. Guidance reaches all running branches, and a cancelled branch's pushes are evidence only. Agent-written context is marked line by line. Seeds and related records follow scope and `include`.
- Budget admission is on in solo and team mode. The configuration from `factory init` sets a $50 daily limit. A refused run appears as `budget_exceeded` with the reason. The owner of the budget window can override it with a reason.
- On a team coordinator, policy edits with `factory team policy set` require `--expect <version>`. Runs pin their policy at compile time. A built-in workflow refused by policy is left out, and a stage without a model is checked against the harness default. Each required gate kind must have a result on the exact change. Guarded effects require human approval, and `never_auto` paths are checked on every bound change.
- Preview access ends with the attempt's lease. The preview gate checks the request host and strips the factory cookie. Local sandbox previews are solo-only, and Docker previews need the pinned gateway image already present. Workers accept plain HTTP relay and model proxy URLs only on loopback.
- A spawn child is created from its parent's plan, and the `spawn:` deduplication prefix is reserved for spawn. The old `params.paths`, `params.seeds` and `params.contextSeeds` keys are removed.

### Security

- Upstream credentials stay at the coordinator. Workers and sandboxes use scoped grants. The secret guard redacts keys and values, including Slack, Linear and Tailscale credential shapes.
- Forged intake and unauthorized approvals are refused server-side. Full replicas contain restricted data and are reserved for maintainers and admins.

### Known limitations

- One coordinator writes for the team. There is no standby, promotion or handoff. If its machine goes away, the team waits for it to return with its store. Replicas can browse their last synced copy. Restoring a coordinator from a backup is unsupported. Replicas stop on a restored store, and effects after the backup may run again.
- A lookup effect can duplicate if the provider commits the first call more than two minutes after the factory lost track of it. If the outcome cannot be settled, a person reviews the block. Notifications are delivered at least once.
- Workers connect over a Unix socket or factory-net on a tailnet. HTTPS peer transport serves replica sync and enrolment only. Start factory-net separately.
- The relay can read delivery bodies. A delivery evicted before the coordinator pulls it is lost and recorded as lost. The relay's timestamps are untrusted.
- Slack and Linear requesters need directory accounts. Privileged GitHub and tailnet bindings need stable provider IDs. An unbound GitHub requester's approvals that exclude the requester must be decided on GitHub.
- Joining means watching and sending guidance. Taking over a sandbox and previews during approval review are Phase 3 work. Tailnet policy must allow access to the worker's preview ports.

### Upgrade notes

- Drain active runs before upgrading. On first coordinator start, a 0.1 store migrates in one transaction. Its events, command receipts and pending outbox and timer entries become a replication baseline. Replicas wait for the whole baseline before serving it. The budget book rebuilds from the log once. Runs created before group attribution contribute to the other applicable windows. Pending lookup effects from 0.1 follow the same ambiguity wait before redelivery.
- Keep the coordinator's installation ID with your operational records, separately from the state directory. Losing that ID locks the coordinator out of its team store. There is no rebind command. See [ADR-0018](docs/decisions/0018-coordinator-authority.md) and the [upgrade runbooks](docs/runbooks/).
- Stores from early, unpublished Wave 4 builds have three upgrade limits. Before P2-F81, a restored model account can retain its original scope and an old path-backed lease can outlive its reservation until renewal. Before P2-F80, a run missing its producer map can resolve an equal-content producer reference using the old lookup and differ on replay. These limits concern upgrades between Wave 4 builds.

### Still to check live

- Run the first Phase 1 agent-to-PR workflow with the owner's GitHub App and model access. Then verify two machines on a real tailnet, including remote Docker, worker loss and coordinator restart, offline replica browsing and identity in the web app.
- Check Slack cards, commands and linking, Linear app assignments and sessions, real Sentry and PagerDuty deliveries, signed outbound webhooks on a public HTTPS receiver, and web push on a phone. iOS needs the app installed from HTTPS.
- Exercise MCP with a real OAuth server and hosted client metadata (CIMD) through PKCE, filtered tools, remote Docker and the local Factory MCP claim and submit flow. Validate Linux Docker and the real worker egress path. Run OpenCode and Pi against live harnesses with the owner's approval.
- Try live fanout of three, spawn with dependencies, a git catalog profile, previews and guidance on two tailnet machines, concurrent group-budget admission and the weekly report. Run the four-week pilot with 3–5 teams of 3–15 engineers.
- The owner still needs to settle relay hosting, licensing and terms, whether partners need ARR, and the release go-ahead. See the [Phase 2 owner checklist](docs/phase-2/plan.md#needs-the-owner).

## [0.1.0] - Unreleased

### Added

- Run verification gates on pull requests from people or agents. Run them locally with a Docker verifier or in GitHub Actions and post an evidence card as a GitHub check.
- Start the coordinator and web app with `factory up`. Browse runs, gates, timelines, traces, approval requests, and acceptance and cost trends in Insights.
- Use `factory init` to detect project commands and write factory configuration. Validate it, inspect the execution plan, simulate a workflow, or replay a recorded run.
- Turn a labelled GitHub issue, a schedule, or a work item from the web app into a workflow run. Run Claude Code in Docker or Codex over SSH, open a draft PR, and review before merging.
- Set per-run budgets and see estimated costs before starting work.

### Security

- Verification and human approval bind to the exact change that will be applied. A change to the commit requires a fresh review.
- Docker agent sandboxes use an egress gateway. The model proxy uses per-run tokens, and the git proxy restricts writes to the run's branch.
- Gates check required checks, test commands, changes to protected files, diff size and secrets. The local red-team suite exercises the boundaries with recorded fixtures.

### Known limitations

- macOS binaries are signed ad hoc. Notarization is pending, so downloaded archives need `xattr -d com.apple.quarantine` before extraction.
- Native Linux and rootless Docker or Podman are lightly tested.
- No live model run has been recorded yet.
- The daily budget (`budgets.daily` in `factory.yaml`) is recorded but not enforced; per-run limits are. Budget admission comes in Phase 2.
- In solo mode nobody can waive a gate or settle an inconclusive one on your own issue: only the owner may waive, and separation of duties refuses the owner as requester. Guide the agent, re-run the gate, or cancel instead.

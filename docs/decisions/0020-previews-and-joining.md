# ADR-0020: Previews and joining a running session

- **Status:** proposed
- **Date:** 2026-11-27
- **Task:** P2-00d · **Author:** design agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §8 (LightSprint: "a live preview per task", "join a running agent and steer it"), §5.10 (the Run detail's Sandbox tab: "take control or release"), §5.3 (workers and sandboxes), §5.4 (harness drivers), §9 Phase 2 ("Preview environments")
- **Related:** ADR-0005 (factory-net, `expose`, WhoIs), ADR-0011 and ADR-0012 (Docker and SSH sandbox networking), ADR-0014 (workers, leases, relays), ADR-0015 (who may do what), ADR-0001 (the exec drivers)

## Question

The 2d checkpoint asks for "a preview URL per run, and joining a running session". Phase 2 has to decide:

- how a port inside a run's sandbox reaches people on the tailnet, for each sandbox provider, and who may open it;
- how long a preview lives, and what the log records;
- how a person joins an agent's running session: watching it, and sending it guidance;
- whether "take control or release" (§5.10) is realistic in Phase 2, and what isn't;
- how all of this stays inside the rules: a person typing into the agent's box must not bypass the gates or the approval of the exact artifact.

## What exists

- **Sandboxes** (`packages/sandbox`): `SandboxSpec.ports`, `Sandbox.expose(port)`, and the `exposedPorts` capability. No provider has it: Docker sandboxes run on the `none` network with one Unix socket per trusted proxy (ADR-0011); SSH VMs reach the proxies through reverse tunnels on one ControlMaster (ADR-0012); `local` runs directly on the host.
- **factory-net `expose`** (`go/factory-net/internal/api/expose*.go`): publishes a tailnet port to a loopback TCP or Unix-socket target, with TLS none, Tailscale certificates or files. It strips incoming `Factory-Net-*` headers and sets `Factory-Net-Remote-Addr`. `Private: true` requires an owner-only socket, which is how the coordinator's own tailnet listener is mounted (ADR-0015).
- **Harness drivers** (`packages/harness`): all four (Claude Code, Codex, OpenCode, Pi) are exec drivers, one process per turn, with `supportsInterrupt` by signal and `supportsResume`. None has `supportsSteering`: no message can be put into a running turn.
- **The agent stage** (`packages/agent-stage`) already runs follow-up turns on the same session (missing outputs) and redacts secrets from what it reports. `AgentStageHooks.onEvent` carries harness events, and nothing forwards them past the worker.
- **Workers** (ADR-0014) dial the coordinator and never accept connections; every grant lapses with the lease. A lease renews about every 20 seconds at the default 60-second TTL.
- **`guide`** today applies only to a run blocked on a failed gate, and to review guidance through `github_review`. An approver's web `guide` is refused.

## Options considered

### Where a preview is served

| Option | For | Against |
| --- | --- | --- |
| **From the worker that runs the sandbox, through a preview gate there; the coordinator authorises each viewer** (chosen) | One hop from person to sandbox; the identity comes from the worker's own WhoIs, the authority from the coordinator's directory; no new path from the coordinator to workers | A worker host enforces the coordinator's answer, so it must be trusted to. It already is: it relays the run's git and model traffic |
| Through the coordinator, which proxies to the worker | All authorisation in one process | Workers accept no connections, so the coordinator would need a way in to each one; two hops for every request and every live-reload socket |
| A capability URL (a secret in the link) | No call to the coordinator per viewer | A link pasted into a chat or a ticket opens the preview for anyone on the tailnet; the factory never puts secrets in URLs people share |

### How long a preview lives

| Option | For | Against |
| --- | --- | --- |
| **The attempt's lease** (chosen) | The sandbox exists exactly then; nothing outlives the lease, which is how every grant already works | No preview once the agent has submitted, so not during review |
| Kept after submission until the approval is decided | A reviewer sees the change running | The sandbox would outlive its lease, with no fence to authorise viewers against and no capacity accounting; on a worker restart it is simply gone |
| A fresh review sandbox from the change's head, on demand | The best review experience | A new kind of lease and a new sandbox lifecycle. Phase 3 |

### Guidance into a live session

| Option | For | Against |
| --- | --- | --- |
| **A new turn on the same session: interrupt the running one, or wait for it to end** (chosen) | Works with every Phase 2 driver (interrupt and resume); recorded and authorised like any action | Not instant: up to one heartbeat to arrive, and an interrupt loses the turn's unfinished work |
| Inject into the running turn | Instant, nothing lost | No Phase 2 driver can (`supportsSteering: false`) |
| Write into the harness's stdin or a terminal | — | The exec drivers close stdin after the prompt; a terminal is take-control, below |

## Decision

**GO WITH CONDITIONS:** a run's runner may declare a preview port. While an attempt's lease lives, the worker running it serves that port to the team on the tailnet through a preview gate, which asks the coordinator whether each viewer may read the run. A person joins a running attempt by watching its live harness events and by sending guidance, which the agent receives as a new turn on its own session. Take control is not in Phase 2.

### 1. Declaring a preview

`RunnerSpec.preview` (additive, `runner.schema.json`):

```yaml
spec:
  preview:
    port: 3000                 # where the app listens inside the sandbox (1024–65535)
    command: "pnpm dev --port 3000 --host 127.0.0.1"   # optional: started by the stage, in the background
    ready_path: /              # optional: GET it until it answers before opening the preview
```

- With `command`, the agent stage starts it in the sandbox once the runner's `setup` has finished, in the workspace, with the sandbox's environment, and stops it with the sandbox.
- Without it, the agent may start the app itself; the stage's instructions tell it the port.
- A preview needs a provider with `exposedPorts`. Without one, the attempt runs as usual and its timeline says "this sandbox provider can't expose ports, so the run has no preview".

### 2. How a sandbox port reaches the tailnet, per provider

Every provider's `Sandbox.expose(port)` returns a **host-side endpoint on the worker host**: `http://127.0.0.1:<port>` or `unix:<path>`. Nothing else: the worker's preview gate is the only thing that publishes it.

| Provider | Inside the sandbox | Host-side endpoint |
| --- | --- | --- |
| **docker**, native Linux | The runner's in-sandbox relay (the one that already relays the proxies, ADR-0011) listens on `/preview/<port>.sock` in a per-sandbox **preview directory**, the only directory the sandbox may write a socket into, and dials `127.0.0.1:<port>` for each connection | The same socket through its bind mount (one kernel): `unix:<preview dir>/<port>.sock`, in a 0700 directory of the worker's |
| **docker**, Docker Desktop (macOS) | As on Linux, in a Docker volume | A socket made inside Docker's VM can't be opened from macOS, so the trusted gateway container (ADR-0011) dials it and listens on a port Docker publishes on the host's `127.0.0.1` only: `http://127.0.0.1:<published>` |
| **ssh** | Nothing new: the app listens on the VM's loopback | A local forward on the existing ControlMaster: `ssh -O forward -L <dir>/<port>.sock:127.0.0.1:<port>`, `unix:<dir>/<port>.sock` in a 0700 directory |
| **local** (direct) | The app listens on the host's loopback | `http://127.0.0.1:<port>` |

- The sandbox gets no new route out. Its egress stays as it was; the preview directory holds only the relay's sockets, and nothing in it reaches a proxy.
- On Docker Desktop, the published loopback port is reachable by any process on the worker host, without the gate. The worker host is trusted (a tagged node or its owner's own machine, ADR-0015), and a preview holds no credential, so this is accepted and noted.

### 3. The preview gate

A small HTTP proxy in the worker process (`factory worker`, and the coordinator's own worker in `factory up`), one per preview:

- **Listens on a 0600 Unix socket** that factory-net publishes with `expose` (`Private: true`) on a tailnet port from the worker's preview range (`--preview-ports`, default 7400–7449). So `Factory-Net-Remote-Addr` can only have come from factory-net, as for the coordinator's UI. One port per preview, so each preview is its own origin. TLS as the coordinator's UI is configured (`Integrations.web.https`), else plain HTTP on the tailnet.
- **For each new viewer:** WhoIs on `Factory-Net-Remote-Addr` (its own factory-net) gives the identity. A tagged node is refused (403, not a person). Otherwise the gate asks the coordinator, `WorkerService.previewViewer(worker, fence, { previewId, identity })`. The coordinator resolves the identity (`DirectoryView.resolve`), and allows it when the principal may `read` the run and the preview is still open under that live lease. The gate keeps the answer for at most 60 seconds, and never past the lease.
- **Strips** every incoming `Factory-Net-*` header (factory-net already does), and the factory's own session cookie, from requests; drops any `Set-Cookie` for that cookie from responses. A preview on the coordinator's host shares its host name, and browsers don't separate cookies by port.
- **Adds** `Content-Security-Policy: frame-ancestors 'none'`. The Run detail opens a preview in a new tab, never in a frame.
- **Carries WebSocket upgrades** (dev servers' live reload) and streams responses.
- **Solo mode:** no tailnet is needed. The gate listens on `127.0.0.1:<port from the range>` for the owner, as the solo UI does, and asks nothing: solo mode assumes a single-user machine.
- **Team mode without a tailnet** (workers on one machine over a Unix socket) and **HTTPS workers** (device keys, ADR-0014's known limit): no preview, and the timeline says why. Loopback is not the owner in team mode.

**Who may open a preview:** in team mode, a person the directory lets `read` the run, reaching the worker over the tailnet. The same people who may read its diff. Never a tagged node, never plain loopback.

### 4. Lifetime and what is recorded

- **Opened** when the sandbox is up, the app answers `ready_path` (or, without one, the gate is listening), and factory-net has published the port. The worker reports it (`WorkerService.previewOpened(worker, fence, { port, url })`), and the coordinator records **`preview.opened`** `{ runId, stage, leaseId, previewId, port, url, node }`. `previewId` is `pv:<leaseId>:<port>`, so a retried report lands once.
- **Closed** when the lease ends, however it ends: the coordinator records **`preview.closed`** `{ runId, stage, previewId, reason }` in the transaction that ends the lease, with reason `attempt_ended` (a report or release), `lease_lost` (expired or reclaimed) or `canceled`. The worker unpublishes the port and destroys the sandbox as it does today. A preview whose app died or whose port couldn't be published is reported closed by the worker (`previewClosed`, reason `failed`).
- **Viewing isn't recorded.** Opening a preview is reading the run, and reads aren't recorded anywhere else.
- **Read models:** `RunSummary.previews` lists the open ones (`PreviewView { previewId, stage, port, url, openedAt }`), and `TEAM_API_ROUTES.runPreviews` returns them.

### 5. Joining a running session

**Watching.** A person who may `read` the run opens `TEAM_API_ROUTES.runSession`, an SSE stream of the running attempt's harness events:

- The executor passes each event to `AgentStageHooks.onEvent` after its secret guard has redacted it, as it already does for the trace.
- The worker runner forwards them to the coordinator: in process for the coordinator's own worker; for a remote worker, `WORKER_ROUTES.sessionEvents` (`{ fence, events }`), batched (at most one second or 64 events), best effort, dropped when the coordinator is slow.
- The coordinator keeps the last 1,000 events per lease **in memory only**: not in the log, not on replicas. A new subscriber gets that tail, then live events. When the lease ends, the stream ends.
- The transcript recorded at the end of the attempt is still the evidence; the live stream is a view.

**Guiding.** `RunActionRequest` `guide` gains an optional `live: "interrupt" | "next_turn"`.

- **When:** only while an agent attempt of the run holds a live lease. Otherwise `not_applicable`, as today. Without `live`, `guide` keeps its Phase 1 meaning.
- **Who:** the run's steerers, as `guide` already allows: its requester (`runs.act_own`) or anyone with `runs.act_any`. Not approvers as such: review guidance stays on the review.
- **Authenticated** like every action: the server attaches its proof (`via.authenticatedBy`), and the decider checks `canActAs` on the directory read in the action's transaction (ADR-0015).
- **Recorded:** `session.guidance_sent` `{ runId, stage, guidanceId, message, mode }`, by the person, at most 4,000 characters.
- **Delivered:**
  - each lease renewal's answer carries the guidance recorded for that attempt and not yet delivered (`LeaseRenewal.guidance`); the coordinator's own worker gets the same through the in-process service;
  - the worker runner hands it to the executor (`AgentStageHooks.session.onGuidance`);
  - `interrupt`: the executor interrupts the running turn (all four drivers, by signal), then starts a turn on the same session whose input is the guidance; `next_turn`: it waits for the turn to end, then does the same;
  - where a driver gains `supportsSteering`, the executor may put the guidance into the running turn instead;
  - the worker reports what happened (`WorkerService.guidanceDelivered`), and the coordinator records `session.guidance_delivered` `{ runId, stage, guidanceId, outcome }`, with outcome `interrupted`, `next_turn`, `injected` or `unsupported` (a harness that can't resume);
  - guidance still undelivered when the lease ends is recorded `not_delivered` in that transaction. The timeline says so; the person can send it again on the next attempt or with `guide` on the next block.
- **Latency:** up to one heartbeat, about 20 seconds at the default TTL.
- **Budget:** a guidance turn counts against the attempt's limits (cost, time and `max_turns`) like any other turn.
- **What the agent sees:** "Guidance from <display name> (<role>), sent through the factory: …", in its own section, with a reminder that the stage's rules and outputs still apply.

### 6. Take control or release: not in Phase 2

Phase 2 does **not** build:

- a terminal or an editor into a sandbox, from the browser or the CLI;
- a person editing the agent's workspace in place;
- a pause that holds a sandbox and its lease while a person works.

Why:

- **No way in.** A person reaches a sandbox only through its worker, and workers accept no connections except the preview gate. A terminal is a two-way stream through the worker, with its own authorisation, recording and time limit.
- **Attribution.** A person's edits in the sandbox reach the forge as the agent's push. Separation of duties would need that person recorded as a pusher of the change, which the push evidence (ADR-0014) can't tell.
- **The sandbox isn't a workstation.** It has no credentials and default-deny egress, so a person's own tools mostly don't work in it.
- **Holding a lease for a person** needs a lease state that waits on a person, with a cap and with capacity counted while nothing runs.

These are Phase 3. The nearest Phase 2 has: an `interrupt` guidance; or letting the run finish and pushing to its pull request's branch with your own tools, which makes you its last pusher, excluded from approving it, as today.

### 7. The gates and the approval still hold

Nothing a person does through a preview or a guidance reaches the artifact except through the agent's own work:

- **Pushes** still go only through the lease's git session, to the stage's one ref; the coordinator still builds the `git/change` from the frozen push evidence and refuses a report that differs (ADR-0014).
- **Gates** run in the verifier sandbox on the coordinator, on what was pushed, as before; guidance can't skip, waive or reorder one.
- **Approval** binds to the artifact's hash, as before; a new head clears it.
- **Separation of duties:** sending guidance doesn't exclude the sender from approving, as a reviewer's comments don't. A requester who guides their own run is still excluded as its requester. Whether a guider should be excluded too is a question for the owner.
- **A preview can change the sandbox's state** (a form a viewer submits writes a file). That reaches the change only if the agent then commits and pushes it, and then it is checked and bound like everything else the agent pushed.

## Consequences

- **New contracts:**
  - `RunnerSpec.preview` (`RunnerPreview`) in `runner.schema.json`;
  - events `preview.opened`, `preview.closed`, `session.guidance_sent`, `session.guidance_delivered`; `PreviewView` and `RunSummary.previews`;
  - in the workflow contract: `LiveGuidance`, `GuidanceDelivery`, `LiveSession`, `AgentStageHooks.session`, `LeaseRenewal.guidance`, `PreviewOpenedReport`, `PreviewViewerRequest`, `PreviewViewer`, and optional `WorkerService` methods `previewOpened`, `previewClosed`, `previewViewer`, `sessionEvents`, `guidanceDelivered`;
  - in the sync contract: `WORKER_ROUTES.previewOpened`, `previewClosed`, `previewViewer`, `sessionEvents`, `guidanceDelivered`;
  - in `api.ts`: `guide`'s `live`, `TEAM_API_ROUTES.runPreviews` and `runSession`, `RunPreviewsResponse`, `SessionEvent`.
- **Providers gain `exposedPorts`:** Docker and SSH (P2-41); `local` too.
- **The engine** records the four events and carries guidance on renewals (P2-40b's lane: `decide.ts` and `dispatch.ts`); the worker runner, the executor, the gate and the providers are P2-41's.
- **The architecture plan's §5.10** Sandbox tab should read, for Phase 2: "watch the attempt and send it guidance; open its preview. Take control is Phase 3".

### Conditions

1. **No preview without authority.** A tagged node, an unbound tailnet user with no default role, a forged `Factory-Net-Remote-Addr` on the gate's socket, and a viewer after the lease ended are each refused. A test per case.
2. **Cookies don't cross.** A request through the gate carrying the coordinator's session cookie reaches the sandbox without it; a preview's `Set-Cookie` for it never reaches the browser.
3. **Nothing outlives the lease.** After a report, a release, an expiry and a cancel, the tailnet port is unpublished and `preview.closed` is recorded once; after a coordinator restart too.
4. **Guidance is authorised and lands once.** A viewer's live guidance is refused; a requester's is recorded once per key, delivered once, and its outcome recorded once, across a worker retry and a coordinator restart.
5. **Guidance can't touch the artifact's checks.** A run guided mid-attempt goes through the same report checks, gates and approval binding as one that wasn't (the same test fixtures with and without guidance).

## Not verified

- **Docker Desktop:** that a socket created in a Docker volume can be dialled by the gateway container and published on the host's loopback, and WebSocket upgrades through it.
- **SSH Unix-socket local forwards** added to a running ControlMaster with `-O forward` on the VMs ADR-0012 attests.
- **Dev servers behind a proxy:** Vite, Next.js and others check the `Host` header or need a public URL for live reload; some will need `--host` or an allowed-hosts setting in `command`.
- **Interrupting mid-turn** for Codex, OpenCode and Pi is verified on recordings only (ADR-0001 style live checks are the owner's).
- **Tailnet ACLs:** a person's node must be allowed to reach a tagged worker's preview range. That is the owner's tailnet policy.

## Open questions

- **For the owner:** should sending live guidance exclude the sender from approving the result, like a pusher, or stay like a reviewer's comment (this ADR)?
- **For the owner:** previews during review (a fresh sandbox from the change's head, while an approval is open). The most useful preview for a PM; Phase 3 unless the owner wants it sooner.
- **Database branches** for previews (§8) are a runner option later.
- **Who sees the live stream:** `read`, like the trace. A run on restricted artifacts might want `read_restricted`; Phase 2 has no per-artifact list (ADR-0015's open question).

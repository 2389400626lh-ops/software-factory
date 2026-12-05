# P5-R0 Design Review — ADR-0027 & Phase 5 Plan

- **Reviewer:** `claude-opus-5-5` (cross-vendor design & security review)
- **Reviewed Commit:** `6f6bb6f1acc7f927ed20a36cd2477b7251fcdebd` (`phase-5/pr-00-adr-and-plan`)

**Verdict: GO WITH MINOR FIXES**

There are no Blockers. The overall design holds up:
- One fenced writer stays authoritative.
- Webhooks are treated as hints.
- Jira and Teams carry no approval authority.
- Compensation needs approval.
- Everything is opt-in.

Four High findings change what the Wave 1 and Wave 2 briefs will say, so the ADR text has to be fixed before the P5-01 and P5-02 briefs go out. All fixes are text edits to the ADR and plan; none is a redesign.

There are no `fable-5-2` references in either file. The model keys are `gpt-6.2-astra`, `gpt-6.2-sol`, `claude-opus-5-5` and `claude-sonnet-5-5`, which matches the "OpenAI builds, Claude reviews" split.

## Findings

### High

**H1. In Kubernetes, a credential-holding sidecar would share the untrusted workload's isolation boundary.** (ADR L53, "Only the trusted sidecar/relay attaches scoped git/model/MCP grants")
- ADR-0014 L53 and L271 say no upstream credential leaves the coordinator. ADR-0011's Docker design gets its safety from putting the gateway in a *separate container* that shares only a socket volume with the sandbox.
- In a pod, every container shares one network namespace. Under Kata they also share one guest kernel and VM; under gVisor, one Sentry. A sidecar there sits inside the same boundary as the agent. NetworkPolicy is per pod, so anything the sidecar can reach, the workload can reach too.
- **Fix:** the workload pod gets no credentials at all, including in sidecars. Its NetworkPolicy allows egress only to an out-of-pod relay Service, which runs per node or per cell in a separate trust domain. The relay identifies the caller by a claim binding the reconciler maintains (pod UID or IP mapped to the lease, with anti-spoofing from the CNI). It attaches grants only after checking the live lease, as ADR-0014 requires. If a same-pod relay is kept at all, it may only forward bytes, with no grants, like ADR-0011's in-sandbox Python relay.
- Add a P5-02 test: put a canary credential in the relay, then show it is unreachable from the workload's filesystem, environment, `/proc` and loopback ports.

**H2. Commands over NATS have no defined way to verify who sent them.** (ADR L41 "carry … commands", L43 "authorize commands at the receiver against a verified principal")
- NATS JWTs and NKeys authenticate a *service-role connection*, not the human or worker a command claims to come from. Any holder of publish rights on a command subject could put any principal in the payload.
- **Fix, either:**
  - (a) NATS carries only notices (committed-event and dispatch wake-ups), and every command, claim and report keeps going through the authenticated sync/worker HTTPS routes; or
  - (b) each command travels in an end-to-end signed envelope (device key or workload identity, as peer HTTPS already does) that the coordinator verifies, with the NATS credentials treated as transport authorization only.
- In both cases, state that approval, decision and withdrawal commands are never accepted from the bus.
- I recommend (a) for this phase. It also makes "zero regression to solo/peer" trivially true. Say explicitly that `TransportKind` (`packages/sync/src/contract.ts:292`) does **not** gain `"nats"`, and that NATS is an optional publisher/notifier port behind the existing outbox.

**H3. Phase 4 and Phase 5 lanes collide, and the two kill switches overlap.** (plan L92, P5-10 lane `packages/workflow/{src,test}/withdrawal/**`)
- The unmerged Phase 4 plan (branch `phase-4/pr-00-adr-and-plan`, ADR-0026) gives P4-02 and P4-10 all of `packages/workflow/src/` apart from the shared contract, plus `packages/approvals/src/` and `packages/broker/src/autonomy/`. It also adds "both kill switches" and "per-effect fence/generation" interfaces in P4-01.
- P5-10, P5-08 (`broker/id-jag`) and P5-12 would branch into the same areas. P5-10's emergency withdrawal generation duplicates Phase 4's switch and fence.
- **Fix:** add a sequencing rule to plan §3 and §6. Phase 5 Wave 2 starts only after Phase 4 Wave 2 merges, or the Lead carves `workflow/src/withdrawal/` out of P4-10's lane. Require P5-10 and P5-12 to reuse P4-01's fence/generation and kill-switch interfaces rather than defining parallel ones. ADR numbering 0026 → 0027 is already consistent.

**H4. Two of the native-runner modes don't match the existing isolation and egress rules.** (ADR L59)
- The macOS "sandboxed workspace under a dedicated account" has no default-deny egress. It can read world-readable host state and reach the network freely, which violates ADR-0014 rule 5. Under §5.3 it is effectively the `direct` tier.
- WSL2 runs all of a Windows user's distributions in **one shared utility VM**, so "disposable single-tenant WSL2 VM" only holds if it means one tenant per Windows host account at a time.
- The ADR also doesn't say *how* guests get default-deny egress.
- **Fix:**
  - Label the dedicated-account mode as a distinct, lower isolation tier: off by default, never used for hosted multi-tenant work, and allowed only with per-UID egress denial (a pf anchor or Network Extension) that qualification proves.
  - Virtualization.framework guests get no NAT attachment and only a virtio-vsock path to a host-side gateway, the analogue of ADR-0011's `none` network plus socket.
  - Hyper-V guests use an internal switch or HvSocket only.
  - For WSL2: one tenant per host user, mirrored or localhost networking disabled, and the utility VM shut down between jobs.

### Medium

**M1. SCIM revocation needs named enforcement points.** (ADR L75; plan L80/L82)
- The design is right. Mobile access and refresh tokens are opaque and looked up on the server (`apps/hosted/src/mobile-auth.ts`), so denial at use time is achievable.
- But the code that enforces it lives outside P5-04's lane: `apps/hosted/src/{mobile-auth,push,live-session}.ts`, `packages/notify/src/device-tokens.ts`, broker grants, peer device keys and worker-node enrollments (ADR-0015), and owner MCP worker holds (ADR-0014 L249).
- **Fix:** list these in the I1 scope with one test each.
- State the policy for approvals recorded by a user who is deprovisioned before apply. I recommend re-checking eligibility at apply time, consistent with "approve exactly what is applied".
- State what happens to that user's in-flight runs.

**M2. Wave 1 has hidden shared-type dependencies.**
- P5-03 needs `ForgeKind` (`packages/forges/src/contract.ts:3`, currently `"github" | "gitlab" | "bitbucket"`) and the intake source kinds extended.
- P5-01 and P5-02 need a cell ID and placement-fence type (ADR L43 subject `sf.<cell>…`, L55 "deny restore on … region"), which P5-05 builds in parallel.
- SCIM's revocation generation probably needs a directory fact type, a store migration, or both.
- **Fix:** add a "P5-P1 · Lead prerequisites" row before Wave 1:
  - `ForgeKind` gains `azure_devops` and `forgejo`.
  - Intake gains the new source kinds.
  - Add a stub `packages/residency/src/contract.ts` with `CellId`, `PlacementGeneration` and `PlacementFence`, and exclude it from P5-05's lane. This avoids colliding with P4-01 over `packages/contracts`.
  - Add the SCIM fact types.
- Also: `packages/workflow/src/placement.ts` already exports a pool `Placement`. Name the new type `CellPlacement` to avoid confusion.

**M3. Webhook authentication and outbound SSRF rules are too vague.** (ADR L65, L69, L71)
- Spell out authentication per provider:
  - Azure DevOps service hooks have **no HMAC**. Use a high-entropy secret per subscription in Basic auth or a custom header, compared in constant time, and make the canonical re-read mandatory.
  - Forgejo: HMAC-SHA256 over the raw body.
  - Jira: the HMAC webhook secret, or Connect JWT including `qsh`.
  - Teams: full Bot Framework JWT validation (issuer, audience = app ID). Pin the activity's `serviceUrl` to the JWT claim and an allowlist of Microsoft domains, because the bot posts replies to `serviceUrl`, which is an SSRF and confused-deputy vector.
  - Link a Teams actor by `(tenantId, aadObjectId)`, never by UPN or email.
- Outbound calls: require the existing `@agentrail/net` guard (`packages/net/src/outbound.ts`, which mirrors the factory-net blocklist). `packages/forges/src/http.ts` only pins the origin and errors on redirects; it doesn't check IP ranges or DNS rebinding.
- Private self-hosted Azure DevOps Server or Forgejo in hosted mode should be reached through a BYO worker relay, never by relaxing the guard.

**M4. The Teams approval path is in the wrong package.** (plan L89, lane `packages/notify/{src,test}/teams/**`)
- `notify` is a delivery boundary. Slack's interactive approvals live in `packages/slack`. Callback verification, principal resolution and atomic nonce-plus-decision handling for Teams are approval-path code.
- **Fix:** create a new `packages/teams/**` lane. Keep only the Adaptive Card delivery transport in `notify/teams`. `ApprovalChannel` already includes `"teams"` in `packages/contracts/src/generated/approval-policy.ts:32`, so no contract change is needed.

**M5. Temporal needs a single owner for timers and a runtime plan.** (ADR L85; plan L106)
- Specify a single timer owner per run. Approval expiry, lease expiry and budget timers stay in the coordinator's timer table, or move as idempotent commands. They must never fire from both.
- Temporal activities must carry the coordinator epoch.
- The TypeScript SDK's worker relies on a native core and Node's `vm`, so it won't run under Bun.
- **Fix:**
  - Run the Temporal worker as a supervised Node process behind typed RPC.
  - Keep the client and port code in P5-11's neutral package so it passes both runtimes in `bun run check`.
  - Gate live-worker tests to Node.
  - Make the Lead's neutral `Orchestrator` port an explicit plan row with a local-parity test before P5-11. Today the seam exists only in §5.2 prose; no `Orchestrator` type exists in code.

**M6. The residency inventory leaves out several places customer data goes.** (ADR L79)
- Add model-proxy upstreams and their regions, MCP upstreams, APNs/FCM/Web Push payloads, the webhook relay, OTel and telemetry exporters, and cross-cell NATS leafnode/gateway/mirror links.
- Each should be checked against placement and fail closed. Push payloads should carry opaque references only.

**M7. The model kill-switch has gaps.** (ADR L81; plan L92/L99)
- Lifting a withdrawal isn't specified. Make it an ordinary audited policy edit that never revives cancelled attempts.
- Limit "disconnected fails closed" to the hosted/enterprise proxy, and note that in peer mode the coordinator's model proxy already is the enforcement point (ADR-0014).
- P5-10's lane can't reach the real enforcement points: `workflow/src/{coordinator,scheduler,worker}.ts`, `packages/net/src/data-plane.ts`, relay stream close. List them in the I2 scope so R2 reviews them explicitly.

**M8. Split P5-03.** It covers two full forges across three packages.
- **Fix:** split it into P5-03a (Azure DevOps) and P5-03b (Forgejo). Their subdirectories are already disjoint, and ADR L67 already asks for independent tests.

### Low

- **L1.** Name the JetStream settings: `discard: new`, `Nats-Msg-Id` dedup, no cross-cell stream sources or mirrors for tenant accounts. Add a P5-01 test that work keeps flowing when the broker is down, through HTTPS polling within a bounded latency.
- **L2.** Kubernetes: NetworkPolicy can't filter by FQDN. Deny port 53 entirely and give the relay as a ClusterIP. Back the RuntimeClass requirement with an in-cluster admission policy (for example, a ValidatingAdmissionPolicy), not only with templates. Warm stock must be per cell and tenant-neutral until claimed.
- **L3.** Multi-repo compensation (ADR L89) is already never automatic. Add that each revert run's approval binds the revert artifact hash and current head, meets that repo's separation-of-duties policy, and can't be granted by the coordinator or bot identity. Record the human's choice between stopping and compensating as an auditable decision.
- **L4.** Plan L91: per AGENTS.md, Go helpers belong under `go/`. Justify the new top-level `native/` directory or move it there. Assign Windows real-host qualification to the Lead, since a Mac-based builder can't run it.
- **L5.** Add an import-graph check to I1: `packages/cli` and `packages/core` must not transitively import `nats`, `@temporalio/*`, `transport-nats`, `sandbox-kubernetes` or `orchestrator-temporal`. Today, solo and peer smoke tests appear only at the release gate (plan L125).

## Answers to the checklist

1. **NATS and solo/peer.** Strictly opt-in, with sound tenant accounts, NKeys/JWT and outbox idempotency. Zero solo/peer regression holds once H2 limits the bus to notices and `TransportKind` stays unchanged.
2. **Kubernetes and native runners.** Warm pools that never return used pods, snapshot binding, gVisor/Kata and deny-by-default policy are all good. The zero-credential invariant is **not** preserved until H1 and H4 are fixed.
3. **Enterprise forges and collaboration.** ADR-0018 lost-reply recovery and Teams separation of duties and server-side channel derivation are sound. Webhook authentication and SSRF need M3; Teams needs its own package (M4).
4. **Governance.**
   - SCIM revokes at use time: yes, once the I1 points in M1 are named.
   - Residency fails closed: yes, once the inventory is widened (M6).
   - Temporal stays behind the seam with no SDK in core: yes, once the runtime plan and timer owner in M5 are added.
   - Multi-repo compensation needs independent approval: yes (tighten with L3).
   - Kill-switch: correct in design, with the wiring gaps in M7.
5. **PR split.** Wave 1 lanes are disjoint. Wave 2 collides with Phase 4 (H3). P5-03 is oversized (M8). The plan otherwise follows AGENTS.md: `sf-p5-<task>-*` resource names, hidden-Docker `bun run check`, no live calls, DCO sign-off, and the Lead owns the lockfile and barrel exports.

## Wave 1 kickoff notes

Once the ADR and plan are amended and the Lead lands P5-P1 (`ForgeKind` and intake source kinds, the residency contract stub, SCIM fact types):

- **Can launch in parallel right away:** P5-03a, P5-03b, P5-04 and P5-05. They don't depend on the H1 or H2 text.
- **Launch once the ADR has H1 (relay outside the pod) and H2 (notices only):** P5-01 and P5-02. Both also depend on the residency contract stub.
- All six lanes are disjoint, and none touches `packages/workflow/src/`, so Phase 4's Wave 1 doesn't block Wave 1 here. If the Lead puts any shared type in `packages/contracts/`, sequence it after P4-01.
- Hold the Wave 2 briefs until H3's sequencing decision is recorded.

---

## P5-R0r Recheck (`ca6a039e`)

- **Reviewer:** `claude-opus-5-5`
- **Verdict:** **GO**
- All 17 P5-R0 findings (H1–H4, M1–M8, L1–L5) verified resolved with zero blockers, zero contradictions, and zero prohibited model references.
- Non-blocking Wave 1 notes folded into `docs/phase-5/plan.md`:
  - **N1:** Extended import-graph denylist to cover `@nats-io/*` and `@kubernetes/client-node`.
  - **N2:** Wave 1 package manifests and lockfile prepared in P5-P1a/b before parallel builders branch.
  - **N3:** ADR-0027 and Phase 5 plan status updated to accepted (go with conditions).

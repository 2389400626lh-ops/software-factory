# P2-R1b: review of the GPT- and Gemini-written Phase 2 Wave 1 tasks

- **Reviewer:** Fable 5.2, 2026-11-26.
- **Reviewed:** `phase-2/wave-1` at `c329001`.
- **Verdict:** no high findings, so they can merge. Fix M1, M2 and M3 before P2-20 and P2-24 wire these libraries in, and settle M4 before 2a's system-Tailscale check.

## Medium
1. **M1: in team mode, nobody can decide an approval on a run a system principal requested** (P2-03). Confirmed with a probe.
   - **Where:** `packages/approvals/src/policies.ts:399-411` (`independentChannel`), used at `:306-315` and `:522-526`.
   - **Problem:** when the requester exclusion applies, `independentChannel` returns false for any requester that isn't `kind: "user"`. Sentry and PagerDuty runs are `system:<provider>`, and cron runs are `system:schedule`. After `factory team init`, approving such a run gives `not_eligible`, and a policy with `channels` fails to open (`approval_unsatisfiable`).
   - **Fix:** treat a non-user requester as independent of every human approver. The agent and last-pusher exclusions still apply.
   - **Test:** team mode with a `system:` requester.
2. **M2: Pi turns pattern-scoped permission rules into whole-tool grants** (P2-12). Confirmed with a probe.
   - **Where:** `packages/harness/src/protocols.ts:508-535` (`piToolArgs`). `PI_EXEC_CAPABILITIES.approvals` (`:371-376`) claims `enforcement: "native"` and `toolAllowlist: true`.
   - **Problem:** an allow rule keeps only its tool name (`Bash(git log *)` becomes `bash`), and a deny rule with a pattern is skipped. So the default read-only triage and plan agents launch with `--tools read,find,grep,bash,write,edit`.
   - **Fix:** fail closed. Drop a tool whose allow rule has a pattern Pi can't enforce, and treat a deny with a pattern as a whole-tool deny. Or refuse Pi for allowlist policies with patterns, and correct the capability record.
   - **Test:** the default triage policy mapped through Pi.
3. **M3: unknown lines from Claude Code and Codex now become `raw` transcript events and count toward the 16 MiB cap** (a Phase 1 behaviour change).
   - **Where:** `packages/harness/src/turn.ts:282-287`; `forward` in `packages/agent-stage/src/executor.ts:1333-1347` counts them in `transcriptBytes`.
   - **Problem:** a new chatty record type in a CLI release can make long turns fail with `transcript_too_large`.
   - **Fix:** emit `raw` only for harnesses that opt in (OpenCode, Pi), or cap each raw payload at a few KiB, truncated, and leave it out of the transcript cap.
   - **Test:** add a Claude fixture line with an unknown type.
4. **M4: the system-Tailscale listener can accept non-tailnet traffic that WhoIs then attributes to a real peer** (P2-06). Found by reading; not reproduced.
   - **Where:** `go/factory-net/internal/system/system.go:153-198` (`listen`, `peerListener.Accept`).
   - **Problem:** it binds the tailnet IP on the host's own TCP stack and filters only by source range (`tsaddr.IsTailscaleIP`). It doesn't check the inbound interface. On a LAN numbered inside 100.64.0.0/10, a host that takes a peer's 100.x address can connect and be attributed as that peer. Linux with Tailscale's default netfilter rules drops these packets; macOS, or `--netfilter-mode=off`, may not.
   - **Fix:** bind the listener to the Tailscale interface (`IP_BOUND_IF` on macOS, `SO_BINDTODEVICE` on Linux), or check each accepted connection's inbound interface. Otherwise record it in ADR-0005 as a condition of layer 2, with a live check.
5. **M5: a git session that expired, or was closed unfrozen, can never be frozen, and the dispatcher treats that as retryable** (P2-06b).
   - **Where:** `go/factory-net/internal/gitproxy/session.go:244-250` (`Freeze` returns `ErrMissing`); the caller is `packages/workflow/src/dispatch.ts:399-405`.
   - **Problem:** an attempt that runs to its hard cap lapses its session at `maxExpiresAt`, so the worker's report is refused as `unavailable` on every retry.
   - **Fix:** let `Freeze` succeed on a session that is expired but still held for evidence, and answer 404 only for an unknown id.
   - **Test:** a Go test that freezes after expiry, then calls `pushes`.

## Low
1. **L1: unbound GitHub requesters can't withdraw in team mode.**
   - **Where:** `policies.ts:497-503` requires the actor to be an active directory user.
   - **Fix:** compare exactly, without requiring a directory user. ADR-0015 says a requester may still withdraw.
2. **L2: an egress rule without a port allows every port.**
   - **Where:** `gateway/connect.go:112-116`.
   - **Fix:** default a port-less rule to 443. Separately, CONNECT passthrough doesn't check SNI, so an allowlisted CDN host allows fronting; record that in ADR-0011.
3. **L3: egress dials only the first resolved address.**
   - **Where:** `connect.go:126`.
   - **Fix:** try each vetted address in turn.
4. **L4: data-plane grants have no cap.**
   - **Where:** `api/data_grants.go:84-141` accepts any future `expiresAt`.
   - **Fix:** take a cap at install, and refuse renewals past it, as git sessions do with `maxExpiresAt`.
5. **L5: `Freeze` ignores the request context.**
   - **Where:** `session.go:256-258` waits on an in-flight push with no timeout.
   - **Fix:** pass `r.Context()` and select on it.
6. **L6: broker, a second token under a renewed lease is refused as `run_ended`.**
   - **Where:** `runs.ts:49` compares the stored deadline with the caller's.
   - **Fix:** accept the lease when its id and cap match, and keep the later deadline.
7. **L7: broker key separation is checked by object identity only.**
   - **Where:** `broker.ts:126`.
   - **Fix:** compare key ids at startup, or document it as a sanity check.
8. **L8: broker and intake files grow without bound.**
   - **Where:** `createFileRunStore` (`files.ts:66-70`) never drops ended runs, and push admission keeps a `.done` file per delivery.
   - **Fix:** prune ended runs, and prune admissions older than the source's maximum age.
9. **L9: intake doesn't record stale or unverifiable deliveries.**
   - **Where:** `matcher.ts:385-397`.
   - **For later (P2-34):** define a rule for recording these. Not now.
10. **L10: Sentry refuses an unsupported resource as `inconsistent`.**
    - **Where:** `signature.ts:159-161`.
    - **Fix:** compare the resource only when the body yields one; otherwise verify the signature and ignore the delivery.
11. **L11: relay, a cursor ahead of the relay's counter is silent.**
    - **Where:** `storage.ts:13-23`.
    - **Fix:** return the head sequence, and have the client stop when `after` exceeds it.
12. **L12: relay client has no HTTPS requirement and no response size limit.**
    - **Where:** `client.ts:23-31,79`.
    - **Fix:** require `https:` except on loopback, and cap the page size.
13. **L13: the MCP gateway supervisor's three-restart budget never resets.**
    - **Where:** `supervisor.ts:148-169`. With `hostPort: 0`, each restart can publish a new port no one learns.
    - **Fix:** reset the budget after a healthy interval, and require a fixed port.
14. **L14: the MCP gateway config accepts `http://` upstreams.**
    - **Where:** `config.ts:43-51,92`.
    - **Fix:** require `https:` for non-loopback upstreams.
15. **L15: OpenCode resume is probably broken on current versions.**
    - **Where:** `protocols.ts:327-337`. OpenCode 1.2+ keeps its sessions in SQLite.
    - **Fix:** mark resume unsupported until a live check.
16. **L16: `owner_socket` always resolves to the directory's owner.**
    - **Where:** `directory/src/view.ts:160-164`.
    - **For later:** a note for P2-21, not a change now.
17. **L17: the Docker provider treats an absent `network` as no network.**
    - **Where:** `sandbox/src/docker.ts:215-216`.
    - **Fix:** document it on `SandboxSpec`.

## Test gaps
- Approvals with a `system:` requester, and an unbound requester withdrawing.
- A Claude or Codex fixture with an unknown line.
- The default read-only policy mapped through Pi.
- Egress `excluded` ranges (100.64.0.0/10, 198.18.0.0/15, 2002::/16, 2001::/23): deleting the tailnet range would still pass the suite.
- The system backend's `peerListener` and `Listen`.

## Fix status

The fixes are merged into `phase-2/wave-1`; the re-check is P2-R1c.

- **M1, approvals on system-started runs** (P2-F19). A `system:` requester is independent of every human approver.
- **M2, Pi permission patterns** (P2-F19). Pi fails closed on patterns it can't enforce, and the shipped triage policy grants read, find and grep only.
- **M3, `raw` transcript events** (P2-F19). Only OpenCode and Pi emit them. Claude Code and Codex are back to Phase 1 behaviour, and a Claude fixture now has an unknown line.
- **M4, the system-Tailscale listener** (P2-F18). It's bound to the tunnel interface (`IP_BOUND_IF`/`IPV6_BOUND_IF` on macOS, `SO_BINDTODEVICE` on Linux). Startup is refused if binding fails, or on an unsupported platform. Tested on macOS and in a Linux container. The live check is open.
- **M5, freezing an expired session** (P2-F18). Expired or closed sessions can be frozen and still serve their push records.
- **Lows:**
  - **L1, L6–L8, L10–L15 and L17** (P2-F19). L8 covers both the broker and intake.
  - **L2–L5** (P2-F18), and the four excluded-range tests.
  - **Deferred:**
    - **L9,** recording refused deliveries, goes to P2-34.
    - **L16,** `owner_socket` on a replica, goes to P2-21.
  - **Also for P2-20:** the agent stage should check whether a harness supports resuming across sandboxes (L15).

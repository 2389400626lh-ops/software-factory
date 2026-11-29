# Phase 2 Wave 5 reviews (P2-G1, P2-R5a to P2-R5f)

Wave 5 is Phase 2's exit: CI headroom, the two exit-criteria suites (credentials and recovery), the team docs, and the fixes left from Wave 4.

**Who did what.** GPT-6.2 Sol and Astra wrote every change. Claude and Gemini 4 Neon reviewed them, so every review here is cross-vendor:
- **Gemini 4 Neon:** P2-G1, P2-R5b, P2-R5d.
- **Claude Fable 5.2:** P2-R5a, P2-R5e, P2-R5f.
- **Claude Sonnet 5.5:** P2-R5c, P2-R5c2, the docs.

Each review ran with no live services and no model calls. Each finding below links to the fix that closed it, or says why it was accepted.

## P2-G1: guidance on the exit suites' plans (Gemini 4 Neon, at `1be18ea`)
Neon read the two exit suites' plans against the code before they were far along. The lead checked its two main leads and passed them on.

- **Structured outputs were redacted before `JSON.parse`.** A registered credential spelled with a JSON escape the guard didn't know (`\/`, `s`) was decoded into a stored task list or triage. Fixed in P2-F84.
- **Slack posts were at least once,** through the file-backed people outbox, where ADR-0018's table says `lookup`. P2-53 confirmed it as EXIT-R1; fixed in P2-F90.
- **Rows and sinks the plans missed:**
  - the installation id;
  - the GitHub App's client and webhook secrets;
  - the broker's PKCE values;
  - the MCP gateway's key and session key;
  - Factory MCP child bearers;
  - the resume archive;
  - blackboard notes;
  - the people outbox;
  - subprocess argv.

  Added in P2-52b.
- **Clocks.** The process harness's visibility timeout would have hidden the two-minute hold at `monotonicScale: 100`, and the three-failed-lookups path runs on the wall clock. P2-53 wired both clocks through the harness.

## P2-R5b: P2-55 and P2-57 (Gemini 4 Neon, at `5bc8be5`)
**Verdict: no-go.** 0 high, 3 medium, 3 low, each with a probe on both runners. All fixed.

| Id | Task | Finding | Fix |
|---|---|---|---|
| M1 | P2-55 | An open preview WebSocket survived its viewer's revocation until the lease ended | P2-F88: each renewal re-checks viewers with open sockets and closes revoked ones |
| M2 | P2-57 | A session request during shutdown got `event: end`, so the web client never reconnected | P2-F89: 503 during shutdown, and no `end` from a stream cut by shutdown |
| M3 | P2-57 | Two queued interrupts: the second interrupted the follow-up turn at launch | P2-F89: everything through the last interrupt goes in one turn |
| L1 | P2-55 | A transient renewal failure didn't invalidate cached admissions | P2-F88 |
| L2 | P2-57 | The briefing's header counted only the shown holders | P2-F89 |
| L3 | P2-57 | The guidance form stayed enabled after `end` | P2-F89 |

## P2-R5c and P2-R5c2: the team docs against the code (Claude Sonnet 5.5)
**P2-R5c, at `5014756`: not ready for a design partner.** 1 high, 3 medium, 10 low.

| Id | Finding | Fix (P2-F86) |
|---|---|---|
| H1 | The coordinator's `factory-net node` lacked `--git-port`, so `factory up --serve-workers` failed at startup, in the quickstart and two runbooks | Added; the doc test now checks every `factory-net` flag against the Go source, and requires a git port on the coordinator's node |
| M1 | The installation id's path was wrong on macOS, and nothing said to back it up | Paths per OS, and a backup step |
| M2 | "Stop the pilot" left out the tailnet nodes, keys and where secrets live | Listed |
| M3 | Week 3's previews, fanout and spawn had no setup | A "Before week 3" section |
| L1–L10 | Headless login, replica environment, placeholder prices, the complete example, hosted enrollment, socket path length, internal task ids, links, logins, `stalled` | All fixed |

**P2-R5c2, at `9fead4e`: ready for a design partner.** Every finding is fixed, and the doc test fails on the old H1 text on both runners. One cosmetic low remains: a missing period.

## P2-R5a: CI, the credential evidence, P2-F84 and P2-56 (Claude Fable 5.2, at `4dc3e54`)
**Verdict:**
- **Go** for P2-51 and 51b, P2-F84 and P2-56. Ten mutations of the P2-F84 and P2-56 fixes each fail their tests, and 37 forms of non-loopback plain-HTTP judge URL are refused.
- **No-go** for the credential evidence until M1 is fixed.

Counts: 0 high, 1 medium, 11 low.

| Id | Task | Finding | Fix |
|---|---|---|---|
| M1 | P2-52b | The Docker exit test planted its Slack, Linear and intake canaries where the coordinator never read them, so it couldn't fail for them | P2-F92: those cells marked inferred, with positive controls at the fake receivers |
| L1, L2 | P2-51 | The shard check didn't compare the runners' file sets, and read only a test's own text | P2-51d, 51e, 51f |
| L3–L7 | P2-52b | A stale matrix; a cell its test didn't exercise; missing positive controls; scans missing spellings; citations that didn't resolve | P2-F92, P2-F95 |
| L8 | P2-F84 | The `whsec_` shape failed open on three forms | P2-F93 |
| L9 | P2-F84 | A redacted value that stayed valid was stored with its meaning changed (`duplicateOf: "[redacted]"`) | P2-F93, narrowed by P2-F98 |
| L10 | P2-56 | A failed describe was retried on every command | P2-F94: remembered for 30 s |
| L11 | P2-56 | A qualified input could name a later stage or itself | P2-F94: refused at compile |

## P2-R5d: the scrubbing and recovery fixes, and a re-check of P2-R5b (Gemini 4 Neon, at `3f5cd3b`)
**Verdict: go.** 0 high, 0 medium, 5 low.
- **Re-check:** all six P2-R5b findings are fixed, and each test fails when its fix is mutated.
- **Mutations:** 16 of 17 of P2-F85, P2-F90 and P2-F91 were killed; the survivor became L5.

| Id | Task | Finding | Fix |
|---|---|---|---|
| L1 | P2-F85 | `redactDeep`'s withholding fallback replaced typed objects, so the prompt builder could throw | P2-F96: a structure-preserving walk |
| L2 | P2-F85 | Expired git tokens were pruned only on read; the judge proxy token wasn't registered | P2-F96: pruned on insert, capped at 1,024, the token registered |
| L3 | P2-F85 | The restart-time URL shape missed Docker hosts, had no trailing boundary, and didn't register the bare secret | P2-F96 |
| L4 | P2-F85 | A fallback commit message used the unredacted issue title | P2-F96 |
| L5 | P2-F91 | No test proved the check job was saved before the first GitHub call | P2-F97 |

## P2-R5e: the recovery suites and CI, and a re-check of P2-R5a (Claude Fable 5.2, at `3f5cd3b`)
**Verdict:**
- **Go** for CI and P2-F87.
- **No-go** for the recovery evidence until M1 and M2 are fixed. The suites themselves were sound: 45 tests, and 14 mutations each turned their cell red.
- **Re-check:** all twelve P2-R5a findings are fixed.

Counts: 1 high, 2 medium, 9 low.

| Id | Task | Finding | Fix |
|---|---|---|---|
| H1 | P2-F92 | A line anchor in the matrix went stale after P2-F90 moved a test | P2-F95: citations by file, test name and source fragment |
| M1 | P2-53 | The Slack "in flight" and "before receipt" process tests passed without the two-minute hold | P2-F100: an observable outbox pass at 119 s, and the lookup at 120 s |
| M2 | P2-53 | The intake rejection comment was posted twice when GitHub committed the first call after a restart | P2-F99, as EXIT-R4: the reply made durable, held, and looked up |
| L1, L2 | P2-53 | The late-commit boundary for revert and Linear; no fanout push row; no worker fault after the push | P2-F100 |
| L3–L5 | P2-53, P2-F87 | The 100× clock not stated; a leftover helper; a sibling test on the 12 s lease | P2-F100 |
| L6–L9 | P2-51d, 51e | Docker call forms the check missed; no Go in the sandbox job; three Docker tests in no CI job, and the red team on Vitest only; exemptions never re-reviewed | P2-51f; the SSH preview case is lead-run |

## P2-R5f: the last narrow re-check (Claude Fable 5.2, at `c494a70`)
**Verdict: go for Phase 2's exit evidence, recovery and credentials.** 0 high, 0 medium, 4 low.
- **Mutations:** 11 of P2-F99 and 11 of P2-F96 were killed. P2-F100's probes fail as they should. P2-51f's probes exit 1.
- **Probe:** a 14-case probe confirms P2-F98's field list.
- **Suites:** the recovery suites pass 50 of 50, and the credential suites pass 141, on both runners.

| Id | Task | Finding | Disposition |
|---|---|---|---|
| L1 | P2-F99 | An undeliverable rejection reply retried every two minutes forever | P2-F101: bounded like the check-run job |
| L2 | P2-F99 | No test noticed a delivered reply's row not being cleared | P2-F101 |
| L3 | P2-F98 | `profile`, `labels`, `dependsOn` and `id` are sent back by default, with no shipped test pinning each | Accepted |
| L4 | P2-51f | The gate check sees one spelling of each environment gate | Accepted |

## Findings from the exit suites themselves
P2-53's process tests found four effects that didn't meet ADR-0018. Each was fixed to meet it, rather than written in as an exception.

| Id | Finding | Fix |
|---|---|---|
| EXIT-R1 | Slack posted twice after a crash before its receipt | P2-F90: a delivery key in the message metadata, the two-minute hold, a history lookup |
| EXIT-R2 | A vote's card update was lost on a crash | P2-F90: the update recorded before the vote |
| EXIT-R3 | A check run was lost after a provider error and a restart | P2-F91: a durable job keyed by the gate pass |
| EXIT-R4 | The intake rejection comment duplicated after a restart (P2-R5e M2) | P2-F99 |

**P2-52 and P2-52b** found two credential paths by reading the code: credential shapes in people's text reaching a prompt, and blackboard notes stored unscrubbed. Both were fixed in P2-F85.

**CI found one regression.** P2-F93's rejection made the Phase 1 red team's compromised triage fail instead of reaching review. The lead narrowed the rule in P2-F98: free text is stored redacted, and fields the factory acts on are sent back.

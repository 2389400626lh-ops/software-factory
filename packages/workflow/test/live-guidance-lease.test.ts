/**
 * Live guidance and the lease that would carry it (P2-R1 M7, P2-F77): `guide` with `live` is
 * sent only to an attempt whose lease is live in core's lease table as the deciding transaction
 * read it. The run's projection can't say that: it records a lease's grant, never its renewals,
 * and keeps an attempt `leased` after its worker stopped until the sweep reclaims it.
 *
 * The decider takes the rows as the transaction read them (`decideRun`'s `leases`). These tests
 * read them from the coordinator's own store, at the clock the decision is made at, as core's
 * fence check reads a lease's row.
 */
import type { FactoryEvent, RunActionRequest } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  agentAttempts,
  compileFactory,
  decideRun,
  type FactoryDocument,
  type LeaseRows,
  leaseStreamOf,
  type RunCommand,
  userActor,
} from "../src/index.ts";
import { type Coordinator, coordinatorFor, ofType } from "./dispatch-harness.ts";
import { factoryYaml, loadAgent, requester, runnerYaml } from "./fixture.ts";

const TTL = 6_000;
const guide = (message: string): RunActionRequest => ({
  kind: "guide",
  message,
  live: "next_turn",
});
type Sent = { guidanceId: string; message: string; stage: { id: string; branch?: string } };
const sentOf = (events: FactoryEvent[]) =>
  ofType(events, "session.guidance_sent").map((e) => e.payload as Sent);

/** Two attempts at one task: a fanout whose two branches each hold a lease of their own. */
const wide: FactoryDocument = {
  file: ".factory/workflows/wide.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.wide", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        {
          id: "generate",
          kind: "fanout",
          width: 2,
          stage: {
            kind: "agent",
            agent: "implementer",
            permissions: "workspace_write",
            outputs: ["change"],
          },
          select: { strategy: "best_by", by: "-diff.lines" },
        },
      ],
    },
  },
};

/**
 * Core's lease rows for the run's leased attempts, as a transaction at `now` reads them: the
 * lease that holds each key then, or none (expired, past its cap, or released).
 */
async function rowsAt(c: Coordinator, runId: string, now = c.clock.now): Promise<LeaseRows> {
  const rows = new Map<string, NonNullable<ReturnType<LeaseRows["get"]>>>();
  const attempts = agentAttempts(await c.t.view(runId));
  await c.t.store.transaction(async (tx) => {
    for (const a of attempts) {
      const key = leaseStreamOf(runId, a.stage);
      const raw = await tx.get("lease", key);
      if (raw === undefined) continue;
      const row = JSON.parse(raw) as {
        holder: string;
        epoch: number;
        generation: number;
        expires: number;
        until?: number;
      };
      if (row.expires > now && (row.until === undefined || now < row.until))
        rows.set(key, {
          holder: row.holder,
          epoch: row.epoch,
          generation: row.generation,
          expires: row.expires,
        });
    }
  });
  return { get: (key) => rows.get(key) };
}

/** What the decider does with a live `guide` on the run as its log stands, given `leases`. */
async function decideGuide(c: Coordinator, runId: string, leases: LeaseRows | undefined) {
  const body: RunCommand = {
    type: "action",
    action: guide("Mind the empty input."),
    actor: requester,
  };
  const decision = decideRun(
    body,
    await c.t.view(runId),
    `run:${runId}`,
    userActor(requester),
    c.clock.now,
    c.t.engine.deps,
    undefined,
    { key: `act:${runId}:test`, ...(leases ? { leases } : {}) },
  );
  return "facts" in decision
    ? { sent: decision.facts.map((f) => [f.type, (f.payload as { stage: unknown }).stage]) }
    : { refused: decision.refusal.code };
}

describe("guide with live reads the lease in core's table, not the run's projection", () => {
  it("is not_applicable once the lease ran out, though no sweep has reclaimed the attempt", async () => {
    const c = await coordinatorFor({ ttlMs: TTL });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    await c.t.drain();
    const a = await alice.assigned("a-1");
    const t0 = c.clock.now;
    // While the lease is live, guidance is sent.
    expect(await decideGuide(c, runId, await rowsAt(c, runId))).toEqual({
      sent: [["session.guidance_sent", a.request.stage]],
    });
    // The worker stops. Its lease runs out, and nothing has swept: the run's projection still
    // shows the attempt leased.
    c.clock.now = t0 + TTL + 1_000;
    expect(agentAttempts(await c.t.view(runId)).map((x) => x.phase)).toEqual(["leased"]);
    // Nothing can deliver it: the action is refused, and records nothing.
    expect(await decideGuide(c, runId, await rowsAt(c, runId))).toEqual({
      refused: "not_applicable",
    });
  });

  it("is sent to a lease its worker renewed, past the deadline the grant recorded", async () => {
    const c = await coordinatorFor({ ttlMs: TTL });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    await c.t.drain();
    const a = await alice.assigned("a-1");
    const t0 = c.clock.now;
    c.clock.now = t0 + 4_000;
    expect((await alice.renew(a.lease.fence)).ok).toBe(true);
    // Past the expiry `lease.granted` recorded, and inside the renewed lease.
    c.clock.now = t0 + TTL + 2_000;
    const granted = ofType(await c.t.events(runId), "lease.granted")[0]?.payload as {
      expiresAt: string;
    };
    expect(Date.parse(granted.expiresAt)).toBeLessThan(c.clock.now);
    expect(await decideGuide(c, runId, await rowsAt(c, runId))).toEqual({
      sent: [["session.guidance_sent", a.request.stage]],
    });
  });

  it("is refused for a key another lease holds now, or the same holder under another epoch", async () => {
    const c = await coordinatorFor({ ttlMs: TTL });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    await c.t.drain();
    const a = await alice.assigned("a-1");
    const mine = (await rowsAt(c, runId)).get(`run:${runId}`);
    if (!mine) throw new Error("no lease row");
    const held = (row: typeof mine): LeaseRows => ({
      get: (key) => (key === `run:${runId}` ? row : undefined),
    });
    expect(await decideGuide(c, runId, held(mine))).toEqual({
      sent: [["session.guidance_sent", a.request.stage]],
    });
    // The sweeper holds the key while it records the stall; a later lease has another epoch.
    for (const other of [
      { ...mine, holder: "sweeper" },
      { ...mine, epoch: mine.epoch + 1 },
      { ...mine, generation: mine.generation + 1 },
      { ...mine, expires: c.clock.now },
    ])
      expect(await decideGuide(c, runId, held(other))).toEqual({ refused: "not_applicable" });
  });

  it("goes to each branch whose own lease is live, and to none whose lease ran out", async () => {
    const compiled = await compileFactory([factoryYaml(), runnerYaml, wide], { loadAgent });
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
    const c = await coordinatorFor({ factory: compiled.value, workflow: "acme.wide", ttlMs: TTL });
    const alice = c.worker("alice-mbp");
    const bob = c.worker("bob-mbp");
    await alice.hello();
    await bob.hello();
    const runId = await c.submit();
    await c.t.drain();
    const a = await alice.assigned("a-1");
    const b = await bob.assigned("b-1");
    expect([a.request.stage.branch, b.request.stage.branch]).toEqual(["b1", "b2"]);
    const t0 = c.clock.now;
    // Both live: both branches get the same words.
    expect(await decideGuide(c, runId, await rowsAt(c, runId))).toEqual({
      sent: [
        ["session.guidance_sent", a.request.stage],
        ["session.guidance_sent", b.request.stage],
      ],
    });
    // Alice renews; Bob's worker has stopped. Past Bob's deadline, with no sweep, only Alice's
    // branch can still be told.
    c.clock.now = t0 + 4_000;
    expect((await alice.renew(a.lease.fence)).ok).toBe(true);
    c.clock.now = t0 + TTL + 1_000;
    expect(agentAttempts(await c.t.view(runId)).map((x) => x.phase)).toEqual(["leased", "leased"]);
    expect(await decideGuide(c, runId, await rowsAt(c, runId))).toEqual({
      sent: [["session.guidance_sent", a.request.stage]],
    });
    // Past Alice's too: no branch holds a live lease, and nothing is recorded.
    c.clock.now = t0 + 4_000 + TTL + 1_000;
    expect(await decideGuide(c, runId, await rowsAt(c, runId))).toEqual({
      refused: "not_applicable",
    });
  });

  it("without a reading of the table (a preview), decides on the projection as before", async () => {
    const c = await coordinatorFor({ ttlMs: TTL });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    await c.t.drain();
    const a = await alice.assigned("a-1");
    c.clock.now += TTL + 1_000;
    expect(await decideGuide(c, runId, undefined)).toEqual({
      sent: [["session.guidance_sent", a.request.stage]],
    });
  });
});

describe("the action itself, through the coordinator", () => {
  // Needs wiring outside P2-F77's lane, for the lead (see the P2-F77 report): core hands a
  // domain's `decide` only its projections, so the run domain can't pass the decider core's lease
  // rows yet. Until it does, the action decides on the projection, as before. Change `it.skip`
  // to `it` with that wiring.
  it.skip("refuses a guide sent after the lease ran out and before the sweep, and records nothing", async () => {
    const c = await coordinatorFor({ ttlMs: TTL });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    await c.t.drain();
    const a = await alice.assigned("a-1");
    const t0 = c.clock.now;
    // Renewed once: live past the deadline its grant recorded, and guidance is taken.
    c.clock.now = t0 + 4_000;
    expect((await alice.renew(a.lease.fence)).ok).toBe(true);
    c.clock.now = t0 + TTL + 2_000;
    expect((await c.t.act(runId, guide("Mind the empty input."), requester)).ok).toBe(true);
    expect(sentOf(await c.t.events(runId))).toHaveLength(1);
    // The worker stops, and the renewed lease runs out. No sweep has run.
    c.clock.now = t0 + 4_000 + TTL + 1_000;
    const before = (await c.t.events(runId)).length;
    expect(await c.t.act(runId, guide("And the trailing newline."), requester)).toMatchObject({
      ok: false,
      error: { code: "not_applicable" },
    });
    expect((await c.t.events(runId)).length).toBe(before);
    expect(sentOf(await c.t.events(runId))).toHaveLength(1);
    expect((await c.t.checkLog()).matches).toBe(true);
  });
});

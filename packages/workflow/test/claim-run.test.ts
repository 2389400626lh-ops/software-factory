/**
 * `Dispatcher.claimRun` (P2-32b; the Factory MCP's `work.claim`, packages/factory-mcp/README.md):
 * a claim cut to one run before admission, through the dispatcher's `WorkerService` with the fake
 * git proxy, data plane, model tokens and broker, and the coordinator's clocks driven by the test.
 * Every test checks the lease log (`lease.granted` on every run, and the git sessions opened) as
 * well as the answers: no other run is ever leased.
 */
import { describe, expect, it } from "vitest";
import {
  compileFactory,
  type FactoryDocument,
  gitSessionIdOf,
  type WorkClaim,
} from "../src/index.ts";
import { type Coordinator, coordinatorFor, ofType, type Worker } from "./dispatch-harness.ts";
import { factoryYaml, loadAgent, runnerYaml } from "./fixture.ts";

const agentStage = {
  kind: "agent",
  agent: "implementer",
  permissions: "workspace_write",
  outputs: ["change"],
};

const implement: FactoryDocument = {
  file: ".factory/workflows/implement.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.implement", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [{ id: "implement", ...agentStage }],
    },
  },
};

const fanout: FactoryDocument = {
  file: ".factory/workflows/fanout.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.fanout", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        {
          id: "generate",
          kind: "fanout",
          width: 2,
          stage: agentStage,
          select: { strategy: "best_by", by: "-diff.lines" },
        },
      ],
    },
  },
};

/** A coordinator whose one pool takes `limit` leases at once. */
async function start(limit = 4) {
  const pools = {
    local: {
      providers: [{ type: "docker", isolation: "container" }],
      max_concurrent_runs: limit,
    },
  };
  const compiled = await compileFactory([factoryYaml({ pools }), runnerYaml, implement, fanout], {
    loadAgent,
  });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  const c = await coordinatorFor({ factory: compiled.value });
  const runs: string[] = [];
  const submit = async (workflow = "acme.implement") => {
    const n = runs.length + 1;
    const runId = await c.t.submit({
      workflow,
      dedupeKey: `acme/app#${200 + n}`,
      source: { type: "github.issue", externalId: `#${200 + n}`, deliveryId: `m-${n}` },
    });
    runs.push(runId);
    await c.t.drain();
    return runId;
  };
  return { c, runs, submit };
}

const claimRun = (
  c: Coordinator,
  w: Worker,
  runId: string,
  claimId: string,
  extra: Partial<WorkClaim> = {},
) =>
  c.dispatcher.claimRun(
    runId,
    w.node,
    { claimId, free: 1, waitMs: 0, ...extra },
    new AbortController().signal,
  );

/** The leases granted on every run, in order, and the runs the git sessions were opened for. */
async function leaseLog(c: Coordinator, runs: readonly string[]) {
  const granted: string[] = [];
  for (const runId of runs)
    for (const e of ofType(await c.t.events(runId), "lease.granted"))
      granted.push((e.payload as { leaseId: string }).leaseId);
  return { granted, sessions: c.git.opened.map((o) => o.runId) };
}

const assignment = <T>(r: { ok: true; value: T | null } | { ok: false; error: unknown }): T => {
  if (!r.ok || r.value === null) throw new Error(`no assignment: ${JSON.stringify(r)}`);
  return r.value;
};

describe("claimRun", () => {
  it("leases the named run, never an earlier ready run in the same pool", async () => {
    const { c, runs, submit } = await start();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const first = await submit();
    const second = await submit();
    const a = assignment(await claimRun(c, alice, second, "c-1"));
    expect(a.request.runId).toBe(second);
    expect(a.lease.fence).toMatchObject({ stream: `run:${second}`, holder: "alice-mbp" });
    // What `claim` answers: the same assignment shape, access and all.
    expect(a.claimId).toBe("c-1");
    expect(a.access.git?.id).toBe(gitSessionIdOf(a.lease.leaseId));
    // The first run is still ready, and nothing was granted on it.
    expect((await c.t.view(first)).current).toMatchObject({ kind: "agent", phase: "ready" });
    expect(await leaseLog(c, runs)).toEqual({
      granted: [a.lease.leaseId],
      sessions: [second],
    });
    // An unrestricted claim still takes the first run.
    const bob = c.worker("bob-mbp");
    await bob.hello();
    expect((await bob.assigned("c-2")).request.runId).toBe(first);
  });

  it("answers null for an unknown, leased or finished run beside a ready one, after the wait", async () => {
    const { c, runs, submit } = await start();
    const alice = c.worker("alice-mbp");
    const bob = c.worker("bob-mbp");
    await alice.hello();
    await bob.hello();
    const leased = await submit();
    const ready = await submit();
    const done = await submit();
    const held = assignment(await claimRun(c, alice, leased, "a-1"));
    expect((await c.t.act(done, { kind: "cancel" }, { kind: "user", id: "requester" })).ok).toBe(
      true,
    );
    for (const runId of ["r_unknown", leased, done])
      expect(await claimRun(c, bob, runId, `b-${runId}`)).toEqual({ ok: true, value: null });
    // The requested wait is honoured before the empty answer.
    const asked = Date.now();
    expect(await claimRun(c, bob, "r_unknown", "b-wait", { waitMs: 120 })).toEqual({
      ok: true,
      value: null,
    });
    expect(Date.now() - asked).toBeGreaterThanOrEqual(100);
    // The ready run beside them was never leased.
    expect((await c.t.view(ready)).current).toMatchObject({ kind: "agent", phase: "ready" });
    expect((await leaseLog(c, runs)).granted).toEqual([held.lease.leaseId]);
    // And it is still the named run's to take.
    expect(assignment(await claimRun(c, bob, ready, "b-ready")).request.runId).toBe(ready);
  });

  it("gives one attempt to one of two sessions racing for it", async () => {
    const { c, runs, submit } = await start();
    const alice = c.worker("alice-mbp");
    const bob = c.worker("bob-mbp");
    await alice.hello();
    await bob.hello();
    const runId = await submit();
    const other = await submit();
    const raced = await Promise.all([
      claimRun(c, alice, runId, "same-id"),
      claimRun(c, bob, runId, "same-id"),
    ]);
    const won = raced.filter((r) => r.ok && r.value !== null);
    expect(won).toHaveLength(1);
    expect(raced.filter((r) => r.ok && r.value === null)).toHaveLength(1);
    const a = assignment(won[0] as (typeof raced)[number]);
    expect(a.request.runId).toBe(runId);
    expect(await leaseLog(c, runs)).toEqual({ granted: [a.lease.leaseId], sessions: [runId] });
    expect((await c.t.view(other)).current).toMatchObject({ phase: "ready" });
  });

  it("reserves nothing for a saturated pool, and takes the named run once a slot frees", async () => {
    const { c, runs, submit } = await start(1);
    const alice = c.worker("alice-mbp");
    const bob = c.worker("bob-mbp");
    await alice.hello();
    await bob.hello();
    const first = await submit();
    const second = await submit();
    const a = assignment(await claimRun(c, alice, first, "a-1"));
    expect(await claimRun(c, bob, second, "b-1")).toEqual({ ok: true, value: null });
    expect((await leaseLog(c, runs)).granted).toEqual([a.lease.leaseId]);
    // A long-polled claim for the second run waits for the pool, then takes the second run,
    // not the first one handed back meanwhile.
    const waiting = claimRun(c, bob, second, "b-2", { waitMs: 10_000 });
    expect((await alice.release(a.lease.fence)).ok).toBe(true);
    const b = assignment(await waiting);
    expect(b.request.runId).toBe(second);
    expect((await c.t.view(first)).current).toMatchObject({ phase: "ready" });
    expect(await leaseLog(c, runs)).toEqual({
      granted: [a.lease.leaseId, b.lease.leaseId],
      sessions: [first, second],
    });
    // The pool is full again: a claim for the first run gets nothing, and reserves nothing.
    expect(await claimRun(c, alice, first, "a-2")).toEqual({ ok: true, value: null });
    expect((await leaseLog(c, runs)).granted).toHaveLength(2);
  });

  it("replays a claim id only to the same worker for the same run", async () => {
    const { c, runs, submit } = await start();
    const alice = c.worker("alice-mbp");
    const bob = c.worker("bob-mbp");
    await alice.hello();
    await bob.hello();
    const runId = await submit();
    const other = await submit();
    const a = assignment(await claimRun(c, alice, runId, "k"));
    // The same worker, the same run: the same assignment.
    const again = assignment(await claimRun(c, alice, runId, "k"));
    expect(again.lease.leaseId).toBe(a.lease.leaseId);
    expect(again.request).toEqual(a.request);
    // Another worker with the same id gets nothing of it.
    expect(await claimRun(c, bob, runId, "k")).toEqual({ ok: true, value: null });
    // The same worker and id for another run, or for any run, is refused: nothing replayed,
    // nothing granted on the other run, and the first lease stands.
    for (const retry of [claimRun(c, alice, other, "k"), alice.claim("k")])
      expect(await retry).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    // So is one racing the original under a new id.
    const raced = await Promise.all([
      claimRun(c, alice, other, "k2"),
      claimRun(c, alice, runId, "k2"),
    ]);
    expect(raced[0].ok && raced[0].value?.request.runId).toBe(other);
    expect(raced[1]).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    const b = assignment(raced[0]);
    expect((await alice.renew(a.lease.fence)).ok).toBe(true);
    expect(await leaseLog(c, runs)).toEqual({
      granted: [a.lease.leaseId, b.lease.leaseId],
      sessions: [runId, other],
    });
  });

  it("refuses a claim id retried for another run after a restart, and hands back nothing", async () => {
    const { c, runs, submit } = await start();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await submit();
    const other = await submit();
    const a = assignment(await claimRun(c, alice, runId, "k"));
    await c.restart();
    await alice.hello();
    // Only the lease's record is left, and it names its run.
    expect(await claimRun(c, alice, other, "k")).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
    expect(c.git.closes).toEqual([]);
    expect(ofType(await c.t.events(runId), "lease.released")).toHaveLength(0);
    expect((await c.t.view(other)).current).toMatchObject({ phase: "ready" });
    // For its own run, the retry is answered as `claim` answers it after a restart.
    expect(await claimRun(c, alice, runId, "k")).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "released" },
    });
    expect(await leaseLog(c, runs)).toEqual({ granted: [a.lease.leaseId], sessions: [runId] });
  });

  it("refuses a worker it hasn't welcomed, and names no run when given none", async () => {
    const { c, runs, submit } = await start();
    const runId = await submit();
    const stranger = c.worker("stranger");
    expect(await claimRun(c, stranger, runId, "s-1")).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
    await stranger.hello();
    expect(await claimRun(c, stranger, "", "s-2")).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
    // A grant withdrawn before the attempt is assigned: refused, nothing leased.
    c.directory.delete("stranger");
    expect(await claimRun(c, stranger, runId, "s-3")).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
    expect((await leaseLog(c, runs)).granted).toEqual([]);
  });

  it("shares a fanout's branches out, one per claim, each under its own lease", async () => {
    const { c, runs, submit } = await start();
    const alice = c.worker("alice-mbp");
    const bob = c.worker("bob-mbp");
    const carol = c.worker("carol-mbp");
    for (const w of [alice, bob, carol]) await w.hello();
    const plain = await submit();
    const runId = await submit("acme.fanout");
    const a = assignment(await claimRun(c, alice, runId, "a-1"));
    const b = assignment(await claimRun(c, bob, runId, "b-1"));
    expect([a.request.stage, b.request.stage]).toEqual([
      { id: "generate", attempt: 1, branch: "b1" },
      { id: "generate", attempt: 1, branch: "b2" },
    ]);
    expect(a.lease.fence.stream).toBe(`run:${runId}/b1`);
    expect(b.lease.fence.stream).toBe(`run:${runId}/b2`);
    expect(a.request.pushRef).toBe(`refs/heads/factory/${runId}/b1`);
    // A replay is the same branch; a third session gets nothing, and the plain run waits.
    expect(assignment(await claimRun(c, alice, runId, "a-1")).lease.leaseId).toBe(a.lease.leaseId);
    expect(await claimRun(c, carol, runId, "c-1")).toEqual({ ok: true, value: null });
    expect((await c.t.view(plain)).current).toMatchObject({ phase: "ready" });
    expect(await leaseLog(c, runs)).toEqual({
      granted: [a.lease.leaseId, b.lease.leaseId],
      sessions: [runId, runId],
    });
    // A branch whose worker went quiet is offered again, to a claim for its run.
    c.clock.now += 30_000;
    expect((await bob.renew(b.lease.fence)).ok).toBe(true);
    c.clock.now += 31_000;
    expect((await bob.renew(b.lease.fence)).ok).toBe(true);
    await c.sweep();
    const again = assignment(await claimRun(c, carol, runId, "c-2"));
    expect(again.request.stage).toEqual({ id: "generate", attempt: 1, branch: "b1" });
    expect(again.lease.leaseId).not.toBe(a.lease.leaseId);
    expect((await c.t.checkLog()).matches).toBe(true);
  });
});

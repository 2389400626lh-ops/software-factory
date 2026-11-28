/**
 * Path reservations at attempt start (P2-40b, the `PathReservations` port): a partitioned fanout's
 * branch takes its partition's paths when its lease is granted, holds them with the lease, and
 * gives them back where the lease ends; an overlap with another holder blocks the run as
 * `conflict`, with `paths` and `conflictsWith`, and the branch is offered again when the other
 * reservation ends; plain stages reserve nothing.
 *
 * The reservations are the real context domain's (`@agentrail/context`), composed into the
 * coordinator's engine as `factory up` composes it, behind `contextReservations`. Workers call
 * the dispatcher's `WorkerService` in-process, as remote workers behind the relay would.
 */

import {
  CONTEXT_PREFIX,
  type ContextService,
  contextDomain,
  contextReader,
  contextService,
} from "@agentrail/context";
import type { ContextReservationHolder, FactoryEvent } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { createProjection } from "../../server/src/projection.ts";
import {
  CONFLICT_RETRY_MAX_MS,
  compileFactory,
  conflictBlock,
  conflictTimerId,
  contextReservations,
  type FactoryDocument,
  type PathReservations,
  parseConflictTimer,
  pathsToReserve,
  type RunView,
} from "../src/index.ts";
import { gate } from "./dispatch-fakes.ts";
import {
  type Coordinator,
  coordinatorFor,
  ofType,
  settle,
  type Worker,
} from "./dispatch-harness.ts";
import { factoryYaml, loadAgent, owner, requester, runnerYaml } from "./fixture.ts";

const sha = (n: number) => n.toString(16).padStart(40, "0");
const TTL = 6_000;

const split = (name: string, partitions: { id: string; paths: string[] }[]): FactoryDocument => ({
  file: `.factory/workflows/${name}.yaml`,
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: `acme.${name}`, version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      gates: { tests: { kind: "command", run: "bun test", enforcement: "hard_mandatory" } },
      stages: [
        {
          id: "build",
          kind: "fanout",
          stage: {
            kind: "agent",
            agent: "implementer",
            permissions: "workspace_write",
            outputs: ["change"],
          },
          partitions,
          integrate: { gates: ["tests"] },
        },
      ],
    },
  },
});

/** Unpartitioned: two attempts at one task. Its branches declare no paths. */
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

const plain: FactoryDocument = {
  file: ".factory/workflows/plain.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.plain", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        {
          id: "implement",
          kind: "agent",
          agent: "implementer",
          permissions: "workspace_write",
          outputs: ["change"],
        },
      ],
    },
  },
};

type Port = PathReservations & { calls: string[]; down: boolean };

/**
 * A coordinator whose engine runs the context domain, with its reservations given to the
 * dispatcher as `factory up` gives them. `calls` lists every call to the port; `down` makes the
 * context service unreachable.
 */
async function coordinator(ttlMs = TTL) {
  const compiled = await compileFactory(
    [
      // Room for two runs' branches at once: the pool's cap is not what these tests are about.
      factoryYaml({
        pools: {
          local: {
            providers: [{ type: "docker", isolation: "container" }],
            max_concurrent_runs: 8,
          },
        },
      }),
      runnerYaml,
      split("split", [
        { id: "frontend", paths: ["web/**"] },
        { id: "backend", paths: ["api/**"] },
      ]),
      split("admin", [
        { id: "admin", paths: ["web/admin/**"] },
        { id: "docs", paths: ["docs/**"] },
      ]),
      wide,
      plain,
    ],
    { loadAgent },
  );
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  const state: { service?: ContextService; port?: Port } = {};
  const calls: string[] = [];
  const c = await coordinatorFor({
    factory: compiled.value,
    workflow: "acme.split",
    ttlMs,
    engine: { domains: [{ prefix: CONTEXT_PREFIX, domain: contextDomain() }] },
    afterStart(t) {
      // `factory up`: the context service over the engine's own `handle`, then its reservations
      // for the dispatcher, before anything is swept or served.
      const service = contextService({
        handle: t.engine.core.handle as never,
        reader: contextReader(t.store),
        clock: () => t.clock.now,
      });
      const real = contextReservations(service, { clock: () => t.clock.now });
      const port: Port = {
        calls,
        down: state.port?.down ?? false,
        async reserve(request, signal) {
          calls.push(`reserve ${request.key} ${request.paths.join(",")}`);
          if (port.down) return { ok: false, error: { code: "unavailable", message: "down" } };
          return real.reserve(request, signal);
        },
        async heartbeat(lease, signal) {
          calls.push(`heartbeat ${lease.reservationId}`);
          if (port.down) return { ok: false, error: { code: "unavailable", message: "down" } };
          return real.heartbeat(lease, signal);
        },
        async release(lease, signal) {
          calls.push(`release ${lease.reservationId} ${lease.reason ?? ""}`.trim());
          if (port.down) return { ok: false, error: { code: "unavailable", message: "down" } };
          return real.release(lease, signal);
        },
      };
      state.service = service;
      state.port = port;
      t.scheduler.workers.reserveThrough(port);
    },
  });
  const held = async () =>
    ((await state.service?.reservations({ repository: "acme/app" })) ?? []).map((r) => ({
      holder: r.holder,
      paths: r.paths,
      expiresAt: r.expiresAt,
    }));
  const start = async (workflow: string) => {
    const runId = await c.submit({ workflow });
    await c.t.drain();
    return runId;
  };
  const contextEvents = async () =>
    (await c.t.events()).filter((e) => e.type.startsWith("context.")).map((e) => e.type);
  return {
    c,
    calls,
    held,
    start,
    contextEvents,
    get port() {
      return state.port as Port;
    },
  };
}

const run = (runId: string, branch: string): ContextReservationHolder => ({
  kind: "run",
  runId,
  branch,
});
const statuses = (events: FactoryEvent[]) =>
  ofType(events, "run.status_changed").map(
    (e) =>
      e.payload as {
        to: string;
        reason?: string;
        detail?: string;
        stage?: { id: string; branch?: string };
        blocked?: { paths?: string[]; conflictsWith?: string };
      },
  );
const phases = async (c: Coordinator, runId: string) =>
  (await c.t.view(runId)).fanout?.branches.map((b) => b.phase);
const iso = (ms: number) => new Date(ms).toISOString();

describe("a partitioned fanout's branch reserves its partition's paths, held with its lease", () => {
  it("takes them when its lease is granted, renews them with it, and frees them at its report", async () => {
    const { c, calls, held, start, contextEvents } = await coordinator();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await start("acme.split");
    const t0 = c.clock.now;
    const a = await alice.assigned("a-1");
    expect(a.request.stage).toEqual({ id: "build", attempt: 1, branch: "b1" });
    // Its partition's paths, for the run's branch, for one lease length.
    expect(await held()).toEqual([
      { holder: run(runId, "b1"), paths: ["web/**"], expiresAt: iso(t0 + TTL) },
    ]);
    expect(calls[0]).toBe(`reserve ${a.lease.leaseId} web/**`);
    // The lease's record names it, so whichever process closes the lease frees it.
    const record = await c.dispatcher.lease(a.lease.leaseId);
    expect(record?.reservation).toMatchObject({
      repository: "acme/app",
      holder: run(runId, "b1"),
      paths: ["web/**"],
    });
    // Taken before the lease was recorded: the reservation is in the log ahead of the grant.
    const all = (await c.t.events()).map((e) => e.type);
    expect(all.indexOf("context.paths_reserved")).toBeLessThan(all.indexOf("lease.granted"));
    // Each renewal of the lease renews it: its deadline moves with the lease's.
    c.clock.now += 4_000;
    expect((await alice.renew(a.lease.fence)).ok).toBe(true);
    expect((await held())[0]?.expiresAt).toBe(iso(t0 + 4_000 + TTL));
    c.clock.now += 4_000;
    expect((await alice.renew(a.lease.fence)).ok).toBe(true);
    expect((await held())[0]?.expiresAt).toBe(iso(t0 + 8_000 + TTL));
    // Its report ends the lease, and frees the paths at once.
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    expect(await held()).toEqual([]);
    expect(await contextEvents()).toEqual([
      "context.paths_reserved",
      "context.reservation_renewed",
      "context.reservation_renewed",
      "context.reservation_released",
    ]);
    // Once: a sweep and a retried report release nothing again.
    await c.sweep();
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    expect(calls.filter((call) => call.startsWith("release "))).toHaveLength(1);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("gives each branch its own partition's paths", async () => {
    const { c, held, start } = await coordinator();
    const alice = c.worker("alice-mbp");
    const bob = c.worker("bob-mbp");
    await alice.hello();
    await bob.hello();
    const runId = await start("acme.split");
    await alice.assigned("a-1");
    await bob.assigned("b-1");
    expect((await held()).map((r) => [r.holder, r.paths])).toEqual([
      [run(runId, "b1"), ["web/**"]],
      [run(runId, "b2"), ["api/**"]],
    ]);
  });

  it("frees them at a hand-back, an expiry and a cancel", async () => {
    const { c, calls, held, start } = await coordinator();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await start("acme.split");
    // A hand-back at shutdown: free at once, and taken again by the branch's next lease.
    const a = await alice.assigned("a-1");
    expect(await held()).toHaveLength(1);
    expect((await alice.release(a.lease.fence)).ok).toBe(true);
    expect(await held()).toEqual([]);
    const again = await alice.assigned("a-2");
    expect((await held()).map((r) => r.holder)).toEqual([run(runId, "b1")]);
    // An expiry: the reservation lapses with the lease, by the context domain's own clock, and
    // the sweep that records the stall releases it.
    c.clock.now += TTL + 1_000;
    expect(await held()).toEqual([]);
    await c.sweep();
    expect(calls.filter((call) => call.startsWith("release "))).toHaveLength(2);
    // A cancel: the lease's close frees it.
    const third = await alice.assigned("a-3");
    expect(third.lease.leaseId).not.toBe(again.lease.leaseId);
    expect(await held()).toHaveLength(1);
    expect((await c.t.act(runId, { kind: "cancel" }, requester)).ok).toBe(true);
    await c.sweep();
    expect(await held()).toEqual([]);
    expect(calls.filter((call) => call.startsWith("release "))).toHaveLength(3);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("frees them when the coordinator restarts and finds the lease over", async () => {
    const { c, calls, held, start } = await coordinator();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    await start("acme.split");
    const a = await alice.assigned("a-1");
    const reservationId = (await c.dispatcher.lease(a.lease.leaseId))?.reservation?.reservationId;
    // A restart inside the lease keeps the reservation, and the lease's next renewal renews it.
    await c.restart();
    await alice.hello();
    expect(await held()).toHaveLength(1);
    expect((await alice.renew(a.lease.fence)).ok).toBe(true);
    expect(calls.at(-1)).toBe(`heartbeat ${reservationId}`);
    // Down past the lease: the startup sweep closes the lease and gives the reservation back.
    c.clock.now += TTL + 1_000;
    await c.restart();
    expect(calls.at(-1)).toBe(`release ${reservationId} expired`);
    expect(await held()).toEqual([]);
  });

  it("frees them when the grant ends before any lease record names them", async () => {
    const { c, calls, held, start, port } = await coordinator();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await start("acme.split");
    // The worker's grant goes while the attempt's request is prepared: nothing is handed out.
    const reserve = port.reserve.bind(port);
    port.reserve = async (request, signal) => {
      c.hooks.checking = () => c.directory.delete(alice.node);
      return reserve(request, signal);
    };
    const refused = await alice.claim("a-1");
    expect(refused).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    expect(calls.map((call) => call.split(" ")[0])).toEqual(["reserve", "release"]);
    expect(await held()).toEqual([]);
    // The branch is offered again, and takes its paths again.
    port.reserve = reserve;
    c.directory.set(alice.node, alice.grant);
    const a = await alice.assigned("a-2");
    expect((await held()).map((r) => r.holder)).toEqual([run(runId, "b1")]);
    expect(a.request.stage.branch).toBe("b1");
  });
});

describe("plain stages reserve nothing", () => {
  it("neither a plain agent stage nor a branch of an unpartitioned fanout asks for paths", async () => {
    const { c, calls, start, contextEvents } = await coordinator();
    const alice = c.worker("alice-mbp");
    const bob = c.worker("bob-mbp");
    await alice.hello();
    await bob.hello();
    await start("acme.plain");
    const plainAttempt = await alice.assigned("a-1");
    expect(plainAttempt.request.stage).toEqual({ id: "implement", attempt: 1 });
    await start("acme.wide");
    const wideAttempt = await bob.assigned("b-1");
    expect(wideAttempt.request.stage).toMatchObject({ id: "generate", branch: "b1" });
    expect((await alice.renew(plainAttempt.lease.fence)).ok).toBe(true);
    expect((await bob.renew(wideAttempt.lease.fence)).ok).toBe(true);
    c.git.push(plainAttempt.access.git?.id ?? "", plainAttempt.request.pushRef ?? "", sha(1));
    expect(
      (await alice.report(plainAttempt.lease.fence, alice.change(plainAttempt.request, sha(1)))).ok,
    ).toBe(true);
    expect(calls).toEqual([]);
    expect(await contextEvents()).toEqual([]);
    expect((await c.dispatcher.lease(plainAttempt.lease.leaseId))?.reservation).toBeUndefined();
    expect((await c.dispatcher.lease(wideAttempt.lease.leaseId))?.reservation).toBeUndefined();
  });

  it("a partitioned branch reserves nothing without a port, as before", async () => {
    const { c, calls, start } = await coordinator();
    c.dispatcher.reserveThrough(undefined);
    const alice = c.worker("alice-mbp");
    await alice.hello();
    await start("acme.split");
    const a = await alice.assigned("a-1");
    expect(a.request.stage.branch).toBe("b1");
    expect(calls).toEqual([]);
  });
});

describe("an overlap blocks the run as conflict, and the branch is tried again", () => {
  /**
   * The first run's branches hold `web/**` (Alice's lease) and `api/**` (Erin's). The second
   * run's `admin` partition is `web/admin/**`, which overlaps the first; its `docs` is free.
   */
  async function overlapping() {
    const s = await coordinator();
    const { c } = s;
    const alice = c.worker("alice-mbp");
    const erin = c.worker("erin-mbp");
    const bob = c.worker("bob-mbp");
    for (const w of [alice, erin, bob]) await w.hello();
    const first = await s.start("acme.split");
    const a = await alice.assigned("a-1");
    const e = await erin.assigned("e-1");
    expect([a.request.stage.branch, e.request.stage.branch]).toEqual(["b1", "b2"]);
    const t0 = c.clock.now;
    const second = await s.start("acme.admin");
    return { ...s, alice, erin, bob, first, second, a, e, t0 };
  }

  it("blocks with the paths and the other run, while the run's other branch goes on", async () => {
    const { c, bob, first, second, a, t0, calls } = await overlapping();
    // Bob's claim: the admin branch's paths are held by the first run, the docs branch's are free.
    const b = await bob.assigned("b-1");
    expect(b.request.runId).toBe(second);
    expect(b.request.stage).toEqual({ id: "build", attempt: 1, branch: "b2" });
    expect(await phases(c, second)).toEqual(["blocked", "leased"]);
    const v = await c.t.view(second);
    expect(v.status).toBe("blocked");
    expect(v.reason).toBe("conflict");
    // The fanout is still the run's position: its branches are still its attempts.
    expect(v.current).toEqual({ kind: "fanout", stage: { id: "build", attempt: 1 } });
    const blocked = statuses(await c.t.events(second)).filter((p) => p.to === "blocked");
    expect(blocked).toEqual([
      expect.objectContaining({
        reason: "conflict",
        stage: { id: "build", attempt: 1, branch: "b1" },
        blocked: { paths: ["web/admin/**"], conflictsWith: first },
      }),
    ]);
    expect(blocked[0]?.detail).toContain(`run ${first} (b1)`);
    expect(blocked[0]?.detail).toContain("web/admin/**");
    // Nothing of a lease was recorded for the branch that waits: no start, no grant.
    const events = await c.t.events(second);
    expect(
      ofType(events, "lease.granted").map((e) => (e.payload as { stage: unknown }).stage),
    ).toEqual([{ id: "build", attempt: 1, branch: "b2" }]);
    // Tried again when the reservation in its way ends.
    const timer = ofType(events, "timer.set")
      .map((e) => e.payload as { timerId: string; fireAt: string })
      .find((p) => parseConflictTimer(p.timerId));
    expect(timer?.fireAt).toBe(iso(t0 + TTL));
    expect(parseConflictTimer(timer?.timerId ?? "")?.branch).toBe("b1");
    // `RunSummary.blocked` names the other run.
    const projection = createProjection({ owner });
    for (const e of await c.t.events()) projection.apply(e);
    expect(projection.getRun(second)?.run.blocked).toMatchObject({
      reason: "conflict",
      conflictsWith: first,
    });
    // The branch that waits is offered to nobody meanwhile: a claim asks for no paths again.
    const asked = calls.length;
    const dan = c.worker("dan-mbp");
    await dan.hello();
    expect(await dan.claim("d-idle")).toEqual({ ok: true, value: null });
    expect(calls).toHaveLength(asked);
    // Its sibling works on: its report is recorded as any branch's.
    c.git.push(b.access.git?.id ?? "", b.request.pushRef ?? "", sha(2));
    expect((await bob.report(b.lease.fence, bob.change(b.request, sha(2)))).ok).toBe(true);
    expect(await phases(c, second)).toEqual(["blocked", "done"]);
    expect((await c.t.view(second)).status).toBe("blocked");
    expect(a.lease.leaseId).toContain(first);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("retries at the other reservation's expiry: still held, it waits on; free, it starts", async () => {
    const { c, alice, erin, bob, first, second, a, e, t0 } = await overlapping();
    const b = await bob.assigned("b-1");
    expect(b.request.stage.branch).toBe("b2");
    // The first run's workers keep their leases, and so their reservations, alive; so does Bob.
    c.clock.now = t0 + 4_000;
    expect((await alice.renew(a.lease.fence)).ok).toBe(true);
    expect((await erin.renew(e.lease.fence)).ok).toBe(true);
    expect((await bob.renew(b.lease.fence)).ok).toBe(true);
    // The timer fires at the expiry the conflict named; the branch is offered again.
    c.clock.now = t0 + TTL;
    await c.t.drain();
    expect(await phases(c, second)).toEqual(["ready", "leased"]);
    // Still in the way, with a later deadline: the branch waits on, on a new timer. The run is
    // blocked as it was, with nothing said twice.
    const carol = c.worker("carol-mbp");
    await carol.hello();
    expect(await carol.claim("c-1")).toEqual({ ok: true, value: null });
    expect(await phases(c, second)).toEqual(["blocked", "leased"]);
    let events = await c.t.events(second);
    expect(statuses(events).filter((p) => p.to === "blocked")).toHaveLength(1);
    const timers = ofType(events, "timer.set")
      .map((e) => e.payload as { timerId: string; fireAt: string })
      .filter((p) => parseConflictTimer(p.timerId));
    expect(timers.map((t) => t.fireAt)).toEqual([iso(t0 + TTL), iso(t0 + 4_000 + TTL)]);
    // The first run's branch reports: its paths are free. At the next timer the branch starts.
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    c.clock.now = t0 + 8_000;
    expect((await erin.renew(e.lease.fence)).ok).toBe(true);
    expect((await bob.renew(b.lease.fence)).ok).toBe(true);
    c.clock.now = t0 + 4_000 + TTL;
    await c.t.drain();
    const started = await carol.assigned("c-2");
    expect(started.request.runId).toBe(second);
    expect(started.request.stage).toEqual({ id: "build", attempt: 1, branch: "b1" });
    events = await c.t.events(second);
    expect(statuses(events).at(-1)).toMatchObject({
      to: "running",
      reason: "conflict_cleared",
      stage: { id: "build", attempt: 1 },
    });
    const v = await c.t.view(second);
    expect(v.status).toBe("running");
    expect(v.fanout?.branches.map((x) => [x.phase, x.conflict])).toEqual([
      ["leased", undefined],
      ["leased", undefined],
    ]);
    expect(first).not.toBe(second);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("a person's retry offers the branch again at once", async () => {
    const { c, alice, bob, second, a } = await overlapping();
    await bob.assigned("b-1");
    // While the paths are still held, a retry tries and waits again: the run stays blocked.
    expect((await c.t.act(second, { kind: "retry" }, requester)).ok).toBe(true);
    expect(await phases(c, second)).toEqual(["ready", "leased"]);
    const carol = c.worker("carol-mbp");
    await carol.hello();
    expect(await carol.claim("c-1")).toEqual({ ok: true, value: null });
    expect(await phases(c, second)).toEqual(["blocked", "leased"]);
    expect((await c.t.view(second)).status).toBe("blocked");
    // The other run finishes its branch; the next retry starts ours, with no timer waited for.
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    expect((await c.t.act(second, { kind: "retry" }, requester)).ok).toBe(true);
    // Offered already: another retry has nothing to do, and says so.
    expect(await c.t.act(second, { kind: "retry" }, requester)).toMatchObject({
      ok: false,
      error: { code: "not_applicable" },
    });
    const started = await carol.assigned("c-2");
    expect(started.request.stage.branch).toBe("b1");
    expect((await c.t.view(second)).status).toBe("running");
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("blocks each branch whose paths are held, and clears only once none waits", async () => {
    const { c, start, held } = await coordinator();
    const [alice, bob, carol, dan] = ["alice-mbp", "bob-mbp", "carol-mbp", "dan-mbp"].map((n) =>
      c.worker(n),
    ) as [Worker, Worker, Worker, Worker];
    for (const w of [alice, bob, carol, dan]) await w.hello();
    const first = await start("acme.split");
    const a1 = await alice.assigned("a-1");
    const a2 = await bob.assigned("b-1");
    // A second run of the same workflow: both of its partitions are held.
    const second = await start("acme.split");
    expect(await carol.claim("c-1")).toEqual({ ok: true, value: null });
    expect(await phases(c, second)).toEqual(["blocked", "blocked"]);
    const blocked = statuses(await c.t.events(second)).filter((p) => p.to === "blocked");
    expect(blocked.map((p) => [p.stage?.branch, p.blocked])).toEqual([
      ["b1", { paths: ["web/**"], conflictsWith: first }],
      ["b2", { paths: ["api/**"], conflictsWith: first }],
    ]);
    // The first run's frontend branch reports; the second run's is retried and starts. Its
    // backend branch still waits, so the run is still blocked.
    c.git.push(a1.access.git?.id ?? "", a1.request.pushRef ?? "", sha(1));
    expect((await alice.report(a1.lease.fence, alice.change(a1.request, sha(1)))).ok).toBe(true);
    expect((await c.t.act(second, { kind: "retry" }, requester)).ok).toBe(true);
    const c1 = await carol.assigned("c-2");
    expect(c1.request.stage.branch).toBe("b1");
    expect(await dan.claim("d-1")).toEqual({ ok: true, value: null });
    expect(await phases(c, second)).toEqual(["leased", "blocked"]);
    expect((await c.t.view(second)).status).toBe("blocked");
    // The backend frees up too: now the run goes on.
    c.git.push(a2.access.git?.id ?? "", a2.request.pushRef ?? "", sha(2));
    expect((await bob.report(a2.lease.fence, bob.change(a2.request, sha(2)))).ok).toBe(true);
    expect((await c.t.act(second, { kind: "retry" }, requester)).ok).toBe(true);
    const d1 = await dan.assigned("d-2");
    expect(d1.request.stage.branch).toBe("b2");
    expect((await c.t.view(second)).status).toBe("running");
    expect((await held()).map((r) => r.holder)).toEqual([run(second, "b1"), run(second, "b2")]);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("a cancel while a branch waits ends the run, its timers and its sibling's reservation", async () => {
    const { c, bob, second, held, first } = await overlapping();
    await bob.assigned("b-1");
    expect((await held()).map((r) => r.holder)).toEqual([
      run(first, "b1"),
      run(first, "b2"),
      run(second, "b2"),
    ]);
    expect((await c.t.act(second, { kind: "cancel" }, requester)).ok).toBe(true);
    await c.sweep();
    const v = await c.t.view(second);
    expect(v.status).toBe("canceled");
    expect(Object.values(v.timers).filter((t) => t.open)).toEqual([]);
    expect(v.fanout?.branches.map((b) => [b.phase, b.outcome])).toEqual([
      ["done", "canceled"],
      ["done", "canceled"],
    ]);
    expect((await held()).map((r) => r.holder)).toEqual([run(first, "b1"), run(first, "b2")]);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("the context service down is no conflict: the claim is refused, and the branch stays ready", async () => {
    const { c, port, start, calls } = await coordinator();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await start("acme.split");
    port.down = true;
    expect(await alice.claim("a-1")).toMatchObject({
      ok: false,
      error: { code: "unavailable", retryAfterMs: expect.any(Number) },
    });
    expect(calls).toHaveLength(1);
    expect(await phases(c, runId)).toEqual(["ready", "ready"]);
    expect((await c.t.view(runId)).status).toBe("running");
    expect((await c.t.events(runId)).some((e) => e.type === "lease.granted")).toBe(false);
    // Back again: the same branch is granted, its paths taken.
    port.down = false;
    const a = await alice.assigned("a-2");
    expect(a.request.stage.branch).toBe("b1");
    expect((await c.dispatcher.lease(a.lease.leaseId))?.reservation?.paths).toEqual(["web/**"]);
  });
});

describe("a lease gets no more time than its reservation is confirmed for (P2-F77, M2)", () => {
  /** The leases still open that hold paths, as their records say: who, and which paths. */
  async function openHolders(c: Coordinator) {
    const out: { holder: ContextReservationHolder; paths: string[] }[] = [];
    for (const e of ofType(await c.t.events(), "lease.granted")) {
      const record = await c.dispatcher.lease((e.payload as { leaseId: string }).leaseId);
      if (record?.reservation && !record.closed)
        out.push({ holder: record.reservation.holder, paths: record.reservation.paths });
    }
    return out;
  }

  it("an outage past the reservation's deadline ends the lease, so no two live leases hold overlapping paths", async () => {
    const { c, port, start, held } = await coordinator();
    const [alice, erin, bob, carol] = ["alice-mbp", "erin-mbp", "bob-mbp", "carol-mbp"].map((n) =>
      c.worker(n),
    ) as [Worker, Worker, Worker, Worker];
    for (const w of [alice, erin, bob, carol]) await w.hello();
    const first = await start("acme.split");
    const a = await alice.assigned("a-1");
    const e = await erin.assigned("e-1");
    expect([a.request.stage.branch, e.request.stage.branch]).toEqual(["b1", "b2"]);
    const t0 = c.clock.now;
    // Another run whose `admin` partition is `web/admin/**`, under the first run's `web/**`.
    const second = await start("acme.admin");
    // The context service is down for longer than a lease: no heartbeat of either reservation
    // lands. The workers go on renewing their leases every third of it.
    port.down = true;
    for (const at of [2_000, 4_000]) {
      c.clock.now = t0 + at;
      expect((await alice.renew(a.lease.fence)).ok).toBe(true);
      expect((await erin.renew(e.lease.fence)).ok).toBe(true);
    }
    // Past the last deadline anything confirmed: the leases are over, and their workers are told.
    c.clock.now = t0 + TTL + 500;
    for (const [w, lease] of [
      [alice, a.lease],
      [erin, e.lease],
    ] as const)
      expect(await w.renew(lease.fence)).toMatchObject({
        ok: false,
        error: { code: "stale_fence", reason: "expired" },
      });
    // The service is back. The reservations lapsed by its own clock, so the other run's branch
    // takes paths that overlap the first run's.
    port.down = false;
    expect(await held()).toEqual([]);
    const b = await bob.assigned("b-1");
    expect(b.request.runId).toBe(second);
    expect(b.request.stage).toEqual({ id: "build", attempt: 1, branch: "b1" });
    // One live holder: the first run's leases ended with their reservations, and stay ended.
    expect((await c.dispatcher.lease(a.lease.leaseId))?.closed?.why).toBe("expired");
    expect((await alice.renew(a.lease.fence)).ok).toBe(false);
    expect(await openHolders(c)).toEqual([{ holder: run(second, "b1"), paths: ["web/admin/**"] }]);
    expect((await held()).map((r) => [r.holder, r.paths])).toEqual([
      [run(second, "b1"), ["web/admin/**"]],
    ]);
    // The first run's attempts are offered again: the one whose paths are now held waits as any
    // conflict does, and the other starts under a reservation of its own.
    await c.sweep();
    expect(await phases(c, first)).toEqual(["ready", "ready"]);
    const again = await carol.assigned("c-1");
    expect(again.request.runId).toBe(first);
    expect(again.request.stage).toEqual({ id: "build", attempt: 1, branch: "b2" });
    expect(await phases(c, first)).toEqual(["blocked", "leased"]);
    expect(
      statuses(await c.t.events(first))
        .filter((p) => p.to === "blocked")
        .map((p) => p.blocked),
    ).toEqual([{ paths: ["web/**"], conflictsWith: second }]);
    expect(await openHolders(c)).toEqual([
      { holder: run(second, "b1"), paths: ["web/admin/**"] },
      { holder: run(first, "b2"), paths: ["api/**"] },
    ]);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("a renewal nothing confirmed gives no time past the last confirmed deadline, and one confirmed again does", async () => {
    const { c, port, start, held } = await coordinator();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    await start("acme.split");
    const a = await alice.assigned("a-1");
    const t0 = c.clock.now;
    port.down = true;
    c.clock.now = t0 + 2_000;
    expect(await alice.renew(a.lease.fence)).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, expiresAt: t0 + TTL, ttlMs: 4_000 },
    });
    // The lease's record keeps the deadline the reservation was last confirmed for.
    expect((await c.dispatcher.lease(a.lease.leaseId))?.reservationUntil).toBe(t0 + TTL);
    c.clock.now = t0 + 4_000;
    expect(await alice.renew(a.lease.fence)).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, expiresAt: t0 + TTL, ttlMs: 2_000 },
    });
    // Back within the deadline: the heartbeat lands, and the lease moves with it again.
    port.down = false;
    c.clock.now = t0 + 5_000;
    expect(await alice.renew(a.lease.fence)).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, expiresAt: t0 + 5_000 + TTL, ttlMs: TTL },
    });
    expect((await held())[0]?.expiresAt).toBe(iso(t0 + 5_000 + TTL));
    expect((await c.dispatcher.lease(a.lease.leaseId))?.reservationUntil).toBe(t0 + 5_000 + TTL);
    // The lease is live past the deadline it had when the service went down.
    c.clock.now = t0 + TTL + 1_000;
    expect((await alice.renew(a.lease.fence)).ok).toBe(true);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    expect(await held()).toEqual([]);
  });

  it("a reservation confirmed for less than the lease bounds the renewal, and ends the lease where it lapses", async () => {
    // A lease of two hours: the context domain holds a reservation for an hour between
    // heartbeats at most, so each is confirmed for less than the lease has.
    const HOUR = 3_600_000;
    const { c, port, start, held } = await coordinator(2 * HOUR);
    const alice = c.worker("alice-mbp");
    const bob = c.worker("bob-mbp");
    await alice.hello();
    await bob.hello();
    const runId = await start("acme.split");
    const t0 = c.clock.now;
    const a = await alice.assigned("a-1");
    expect((await held())[0]?.expiresAt).toBe(iso(t0 + HOUR));
    // Handed out with the reservation's deadline, not the lease's two hours.
    expect(a.lease).toMatchObject({ expiresAt: t0 + HOUR, ttlMs: 2 * HOUR, remainingMs: HOUR });
    c.clock.now = t0 + HOUR / 3;
    expect(await alice.renew(a.lease.fence)).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, expiresAt: t0 + HOUR / 3 + HOUR, ttlMs: HOUR },
    });
    // Nothing confirms it again, and its deadline passes while core's lease has time left: the
    // lease is over all the same, and its attempt is offered again.
    port.down = true;
    c.clock.now = t0 + HOUR / 3 + HOUR + 1_000;
    expect(await alice.renew(a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "expired" },
    });
    expect((await c.dispatcher.lease(a.lease.leaseId))?.closed?.why).toBe("expired");
    expect(c.git.works(a.access.git?.id ?? "")).toBe(false);
    await c.sweep();
    expect(
      ofType(await c.t.events(runId), "lease.expired").map(
        (e) => (e.payload as { leaseId: string }).leaseId,
      ),
    ).toEqual([a.lease.leaseId]);
    expect(await phases(c, runId)).toEqual(["ready", "ready"]);
    port.down = false;
    const again = await bob.assigned("b-1");
    expect(again.request.stage).toEqual({ id: "build", attempt: 1, branch: "b1" });
    expect(again.lease.leaseId).not.toBe(a.lease.leaseId);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("hands nothing out on paths the context domain didn't confirm for the lease as it stands", async () => {
    const { c, port, start, held } = await coordinator();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await start("acme.split");
    // The reservation is taken, the request takes a while to prepare, and the service is down
    // when the assignment would go out: the lease has moved on, and nothing renewed the paths.
    const reserve = port.reserve.bind(port);
    port.reserve = async (request, signal) => {
      const taken = await reserve(request, signal);
      c.clock.now += 2_000;
      port.down = true;
      return taken;
    };
    expect(await alice.claim("a-1")).toMatchObject({
      ok: false,
      error: { code: "unavailable", retryAfterMs: expect.any(Number) },
    });
    // Handed back, with its access gone: the branch is offered again.
    expect(await phases(c, runId)).toEqual(["ready", "ready"]);
    expect(
      ofType(await c.t.events(runId), "lease.released").map(
        (e) => (e.payload as { leaseId: string }).leaseId,
      ),
    ).toHaveLength(1);
    port.reserve = reserve;
    port.down = false;
    const a = await alice.assigned("a-2");
    expect(a.request.stage.branch).toBe("b1");
    // Handed out with the deadline its reservation was confirmed for.
    const record = await c.dispatcher.lease(a.lease.leaseId);
    expect(record?.reservationUntil).toBe(a.lease.expiresAt);
    expect((await held()).filter((r) => r.expiresAt === iso(a.lease.expiresAt))).toHaveLength(1);
    expect((await c.t.checkLog()).matches).toBe(true);
  });
});

describe("core's lease ends where its path reservation does (P2-F81)", () => {
  const HOUR = 3_600_000;

  /** Core's own row for a lease: what a fence check, a renewal and report admission read. */
  const leaseRow = async (c: Coordinator, stream: string) =>
    JSON.parse((await c.t.store.transaction((tx) => tx.get("lease", stream))) ?? "{}") as {
      expires: number;
      limit?: number;
    };

  /** Whether a report was recorded under the lease: core's receipt for its outcome. */
  const reported = async (c: Coordinator, leaseId: string) =>
    (await c.t.engine.core.receipt(`outcome:${leaseId}`)) !== undefined;

  it("a two-hour lease over a one-hour reservation is handed out, renewed and ended at the reservation's deadline", async () => {
    // The review's fixture: the context domain holds a reservation for an hour between
    // heartbeats at most, so core's two-hour lease has time left when the reservation lapses.
    const { c, port, start, held } = await coordinator(2 * HOUR);
    const [alice, erin, bob] = ["alice-mbp", "erin-mbp", "bob-mbp"].map((n) => c.worker(n)) as [
      Worker,
      Worker,
      Worker,
    ];
    for (const w of [alice, erin, bob]) await w.hello();
    const first = await start("acme.split");
    const t0 = c.clock.now;
    const a = await alice.assigned("a-1");
    // The run's other branch is Erin's, who is never heard from again.
    const e = await erin.assigned("e-1");
    expect([a.request.stage.branch, e.request.stage.branch]).toEqual(["b1", "b2"]);
    const stream = a.lease.fence.stream;
    const token = `mt:${a.lease.leaseId}`;
    const grant = `dp:${a.lease.leaseId}`;
    // Handed out: core's own row, the model token and the data-plane grant all end where the
    // reservation does, not at the lease's two hours. The session is the lease's and one TTL.
    expect(a.lease.expiresAt).toBe(t0 + HOUR);
    expect(await leaseRow(c, stream)).toMatchObject({ expires: t0 + HOUR, limit: t0 + HOUR });
    expect(a.access.model?.expiresAt).toBe(t0 + HOUR);
    expect(c.plane.grant(grant)?.expiresAt).toBe(t0 + HOUR);
    expect(a.access.git?.expiresAt).toBe(t0 + HOUR + 2 * HOUR);
    // A renewal moves all of them with the reservation, and no further.
    c.clock.now = t0 + HOUR / 3;
    const until = t0 + HOUR / 3 + HOUR;
    expect(await alice.renew(a.lease.fence)).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, expiresAt: until, ttlMs: HOUR },
    });
    expect((await held()).find((r) => r.paths[0] === "web/**")?.expiresAt).toBe(iso(until));
    expect(await leaseRow(c, stream)).toMatchObject({ expires: until, limit: until });
    expect(c.plane.grant(grant)?.expiresAt).toBe(until);
    c.clock.now = until - 1;
    expect(c.models.valid(token)).toBe(true);
    expect(c.plane.live(grant)).toBe(true);
    // Past the reservation's deadline, with nothing renewed and nothing swept since: core's
    // two-hour lease would have most of an hour left. The reservation lapsed on the context
    // domain's own clock, so its paths are anyone's to take.
    c.clock.now = until + 1_000;
    expect(await held()).toEqual([]);
    // Core: the row ended with the reservation, so the dispatcher's read of it says so.
    expect((await leaseRow(c, stream)).expires).toBe(until);
    expect(await alice.pushes(a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    // Access: the model token and the data-plane grant lapsed with it.
    expect(c.models.valid(token)).toBe(false);
    expect(c.plane.live(grant)).toBe(false);
    // Report admission: a report that arrives now is refused, and nothing is recorded, while the
    // session it pushed through is still open.
    expect(c.git.works(a.access.git?.id ?? "")).toBe(true);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect(await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "expired" },
    });
    expect(await reported(c, a.lease.leaseId)).toBe(false);
    expect(await phases(c, first)).toEqual(["leased", "leased"]);
    expect(ofType(await c.t.events(first), "lease.expired")).toEqual([]);
    // Core's own word on the fence, asked last of these: it retires the row.
    expect(await c.t.engine.core.leases.confirm(a.lease.fence)).toEqual({
      ok: false,
      error: "stale-fence",
    });
    // Another run takes paths under the first run's (`web/admin/**` under `web/**`). The round
    // that starts it sweeps: both of the first run's stalls are recorded, and their access goes.
    const second = await start("acme.admin");
    expect(port.down).toBe(false);
    expect(
      ofType(await c.t.events(first), "lease.expired")
        .map((x) => (x.payload as { leaseId: string }).leaseId)
        .sort(),
    ).toEqual([a.lease.leaseId, e.lease.leaseId].sort());
    expect(await phases(c, first)).toEqual(["ready", "ready"]);
    expect(c.git.works(a.access.git?.id ?? "")).toBe(false);
    const b = await bob.live.claimRun(
      second,
      bob.node,
      { claimId: "b-1", free: 1, waitMs: 0 },
      new AbortController().signal,
    );
    if (!b.ok || !b.value) throw new Error(`no assignment: ${JSON.stringify(b)}`);
    expect(b.value.request.stage).toEqual({ id: "build", attempt: 1, branch: "b1" });
    expect((await held()).map((r) => [r.holder, r.paths])).toEqual([
      [run(second, "b1"), ["web/admin/**"]],
    ]);
    // The first run's report is still refused: one live holder of those paths, and no report
    // from the lease that lost them.
    expect(await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    expect(await reported(c, a.lease.leaseId)).toBe(false);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("a renewal the store runs late gives core's lease no time past the deadline its paths are confirmed for", async () => {
    const { c, port, start, held } = await coordinator();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await start("acme.split");
    const t0 = c.clock.now;
    const a = await alice.assigned("a-1");
    const stream = a.lease.fence.stream;
    // A heartbeat at two seconds confirms the paths for one lease length from then. The store is
    // busy: the transaction that renews core's lease runs a second and a half after the
    // dispatcher worked out how long the lease may have.
    c.clock.now = t0 + 2_000;
    const until = t0 + 2_000 + TTL;
    const heartbeat = port.heartbeat.bind(port);
    port.heartbeat = async (lease, signal) => {
      const kept = await heartbeat(lease, signal);
      c.hooked.beforeEach(() => {
        c.hooked.beforeEach(undefined);
        c.clock.now += 1_500;
      });
      return kept;
    };
    const renewed = await alice.renew(a.lease.fence);
    port.heartbeat = heartbeat;
    expect(c.clock.now).toBe(t0 + 3_500);
    expect((await held())[0]?.expiresAt).toBe(iso(until));
    // The answer names the reservation's deadline, and so does core's row: not a TTL from when
    // its transaction ran.
    expect(renewed).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, expiresAt: until, ttlMs: TTL - 1_500 },
    });
    expect(await leaseRow(c, stream)).toMatchObject({ expires: until, limit: until });
    expect(c.plane.grant(`dp:${a.lease.leaseId}`)?.expiresAt).toBe(until);
    // Just past that deadline, with nothing renewed or swept since: core, the access and report
    // admission have all ended.
    port.down = true;
    c.clock.now = until + 1;
    expect(await alice.pushes(a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    expect(c.models.valid(`mt:${a.lease.leaseId}`)).toBe(false);
    expect(c.plane.live(`dp:${a.lease.leaseId}`)).toBe(false);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect(await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    expect(await reported(c, a.lease.leaseId)).toBe(false);
    expect(await phases(c, runId)).toEqual(["leased", "ready"]);
    expect(await c.t.engine.core.leases.confirm(a.lease.fence)).toEqual({
      ok: false,
      error: "stale-fence",
    });
  });

  it("a renewal the store runs after the paths' deadline ends the lease there", async () => {
    const { c, port, start } = await coordinator(2 * HOUR);
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await start("acme.split");
    const t0 = c.clock.now;
    const a = await alice.assigned("a-1");
    // The context service is down, so the paths stay confirmed to the first deadline, an hour
    // into the lease's two. The renewal is asked for a second before that deadline, and its
    // transaction runs a second after it.
    port.down = true;
    c.clock.now = t0 + HOUR - 1_000;
    const heartbeat = port.heartbeat.bind(port);
    port.heartbeat = async (lease, signal) => {
      const kept = await heartbeat(lease, signal);
      c.hooked.beforeEach(() => {
        c.hooked.beforeEach(undefined);
        c.clock.now += 2_000;
      });
      return kept;
    };
    expect(await alice.renew(a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "expired" },
    });
    port.heartbeat = heartbeat;
    expect(c.clock.now).toBe(t0 + HOUR + 1_000);
    expect((await c.dispatcher.lease(a.lease.leaseId))?.closed?.why).toBe("expired");
    expect((await leaseRow(c, a.lease.fence.stream)).expires).toBeLessThanOrEqual(t0 + HOUR);
    await c.sweep();
    expect(await phases(c, runId)).toEqual(["ready", "ready"]);
  });

  it("a handover's renewals move the lease only as far as a heartbeat confirms its paths", async () => {
    const { c, port, start, held } = await coordinator();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await start("acme.split");
    const t0 = c.clock.now;
    // The git session's open stalls: the handover renews the lease meanwhile, its paths first.
    const opening = gate();
    const reached = gate();
    c.git.hooks.opening = () => {
      reached.open();
      return opening.opened;
    };
    const claim = alice.claim("a-1");
    await reached.opened;
    const stream = `run:${runId}/b1`;
    expect(await leaseRow(c, stream)).toMatchObject({ expires: t0 + TTL, limit: t0 + TTL });
    c.clock.now = t0 + 1_000;
    c.leaseTimers.fire();
    await settle(30);
    expect((await held())[0]?.expiresAt).toBe(iso(t0 + 1_000 + TTL));
    expect(await leaseRow(c, stream)).toMatchObject({
      expires: t0 + 1_000 + TTL,
      limit: t0 + 1_000 + TTL,
    });
    // The context service goes down: the next renewal confirms nothing, and moves nothing.
    port.down = true;
    c.clock.now = t0 + 2_000;
    c.leaseTimers.fire();
    await settle(30);
    expect(await leaseRow(c, stream)).toMatchObject({
      expires: t0 + 1_000 + TTL,
      limit: t0 + 1_000 + TTL,
    });
    // And nothing is handed out on paths the commit's own heartbeat didn't confirm.
    opening.open();
    expect(await claim).toMatchObject({ ok: false, error: { code: "unavailable" } });
  });

  it("a report is admitted under the deadline its paths are confirmed for, and holds them while it is checked", async () => {
    const { c, start, held } = await coordinator();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    await start("acme.split");
    const t0 = c.clock.now;
    const a = await alice.assigned("a-1");
    const stream = a.lease.fence.stream;
    // The report arrives late in the lease, and its evidence takes longer to read than the lease
    // had left: the report renews the paths with the lease, as a heartbeat does, at admission
    // and at each renewal of its hold.
    c.clock.now = t0 + 5_000;
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    const stalled = gate();
    const admitted = gate();
    c.git.hooks.freezing = () => {
      admitted.open();
      return stalled.opened;
    };
    const report = alice.report(a.lease.fence, alice.change(a.request, sha(1)));
    await admitted.opened;
    expect((await held())[0]?.expiresAt).toBe(iso(t0 + 5_000 + TTL));
    expect(await leaseRow(c, stream)).toMatchObject({ expires: t0 + 5_000 + TTL });
    c.clock.now = t0 + 9_000;
    c.leaseTimers.fire();
    await settle();
    expect((await held())[0]?.expiresAt).toBe(iso(t0 + 9_000 + TTL));
    expect(await leaseRow(c, stream)).toMatchObject({ expires: t0 + 9_000 + TTL });
    // Past every deadline the lease had when the report arrived: still live, and recorded.
    c.clock.now = t0 + 12_000;
    stalled.open();
    expect(await report).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, duplicate: false },
    });
    expect(await held()).toEqual([]);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("a report's hold gives the lease no time past paths nothing confirms", async () => {
    const { c, port, start } = await coordinator();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await start("acme.split");
    const t0 = c.clock.now;
    const a = await alice.assigned("a-1");
    // The context service goes down as the report arrives, and reading its evidence outlasts the
    // deadline the paths were last confirmed for: the hold's renewals don't move the lease past
    // it, and the report isn't recorded.
    c.clock.now = t0 + 1_000;
    port.down = true;
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    const stalled = gate();
    const admitted = gate();
    c.git.hooks.freezing = () => {
      admitted.open();
      return stalled.opened;
    };
    const report = alice.report(a.lease.fence, alice.change(a.request, sha(1)));
    await admitted.opened;
    c.clock.now = t0 + 4_000;
    c.leaseTimers.fire();
    await settle();
    expect(await leaseRow(c, a.lease.fence.stream)).toMatchObject({ expires: t0 + TTL });
    c.clock.now = t0 + TTL + 1;
    stalled.open();
    expect(await report).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    expect(await reported(c, a.lease.leaseId)).toBe(false);
    expect(await phases(c, runId)).toEqual(["leased", "ready"]);
  });

  it("a lease that holds no paths is renewed and reported as before, with no limit", async () => {
    const { c, start } = await coordinator();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    await start("acme.plain");
    const t0 = c.clock.now;
    const a = await alice.assigned("a-1");
    c.clock.now = t0 + 4_000;
    expect(await alice.renew(a.lease.fence)).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, expiresAt: t0 + 4_000 + TTL, ttlMs: TTL },
    });
    const row = await leaseRow(c, a.lease.fence.stream);
    expect(row.expires).toBe(t0 + 4_000 + TTL);
    expect(row.limit).toBeUndefined();
  });
});

describe("the pure parts", () => {
  it("names a conflict's timer by its branch, and reads it back", () => {
    const id = conflictTimerId("r_abc", "b12", 7);
    expect(parseConflictTimer(id)).toEqual({ branch: "b12", n: 7 });
    for (const other of ["r_abc:t3", "r_abc:integrate:build:1:2", "r_abc:paths:build:1", ""])
      expect(parseConflictTimer(other)).toBeUndefined();
  });

  it("blocks with our globs, the other run, and the latest expiry within its bounds", () => {
    const now = Date.parse("2026-11-27T10:00:00.000Z");
    const at = (ms: number) => new Date(now + ms).toISOString();
    const block = conflictBlock(
      [
        {
          reservationId: "rsv_1",
          holder: { kind: "user", id: "priya.patel" },
          expiresAt: at(20_000),
          paths: [{ mine: "web/**", theirs: "web/admin/**" }],
        },
        {
          reservationId: "rsv_2",
          holder: { kind: "run", runId: "r_other", branch: "b2" },
          expiresAt: at(50_000),
          paths: [
            { mine: "web/**", theirs: "web/**" },
            { mine: "api/**", theirs: "api/v1/**" },
          ],
        },
      ],
      "r_mine",
      now,
    );
    expect(block).toEqual({
      paths: ["api/**", "web/**"],
      theirs: ["api/v1/**", "web/**", "web/admin/**"],
      conflictsWith: "r_other",
      holders: ["priya.patel", "run r_other (b2)"],
      retryAt: now + 50_000,
    });
    // An expiry already past is tried again shortly, never at once; a far one within the bound.
    const one = (expiresAt: string) =>
      conflictBlock(
        [
          {
            reservationId: "rsv_3",
            holder: { kind: "user", id: "priya.patel" },
            expiresAt,
            paths: [{ mine: "web/**", theirs: "web/**" }],
          },
        ],
        "r_mine",
        now,
      );
    expect(one(at(-5_000)).retryAt).toBe(now + 1_000);
    expect(one(at(24 * 3_600_000)).retryAt).toBe(now + CONFLICT_RETRY_MAX_MS);
    expect(one("not a time").retryAt).toBe(now + CONFLICT_RETRY_MAX_MS);
    expect(one(at(5_000)).conflictsWith).toBeUndefined();
  });

  it("reserves only for a branch of the run's partitioned fanout, in the run's repository", async () => {
    const { c, start } = await coordinator();
    const runId = await start("acme.split");
    const v = await c.t.view(runId);
    const config = c.t.engine.config(v.configDigest);
    expect(pathsToReserve(v, config, { id: "build", attempt: 1, branch: "b2" })).toEqual({
      repository: "acme/app",
      paths: ["api/**"],
      holder: { kind: "run", runId, branch: "b2" },
      partition: "backend",
    });
    // The fanout itself, a branch it doesn't have, another stage, no configuration, no repository.
    expect(pathsToReserve(v, config, { id: "build", attempt: 1 })).toBeUndefined();
    expect(pathsToReserve(v, config, { id: "build", attempt: 1, branch: "b9" })).toBeUndefined();
    expect(pathsToReserve(v, config, { id: "other", attempt: 1, branch: "b1" })).toBeUndefined();
    expect(pathsToReserve(v, undefined, { id: "build", attempt: 1, branch: "b1" })).toBeUndefined();
    const { repo: _repo, ...workItem } = v.workItem;
    const nowhere: RunView = { ...v, workItem };
    expect(
      pathsToReserve(nowhere, config, { id: "build", attempt: 1, branch: "b1" }),
    ).toBeUndefined();
  });
});

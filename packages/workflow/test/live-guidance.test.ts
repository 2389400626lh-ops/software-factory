/**
 * Joining a running session, the coordinator's half (ADR-0020 §5, P2-40b): `guide` with `live`
 * records `session.guidance_sent`; each renewal of the attempt's lease carries what no report has
 * said delivered; `guidanceDelivered` records `session.guidance_delivered` once per guidance,
 * under the lease's fence; guidance still waiting when the lease ends is recorded
 * `not_delivered` in the transaction that ends it; and `sessionEvents` appends to the
 * coordinator's ring only under a live fence, whose stream ends wherever the lease does.
 *
 * Workers call the dispatcher's `WorkerService` in-process, as a remote worker behind the relay
 * would, with the fake git proxy, data plane, model tokens and broker.
 */
import type { FactoryEvent, Principal, RunActionRequest, SessionEvent } from "@agentrail/contracts";
import type { HarnessEvent } from "@agentrail/harness";
import { describe, expect, it } from "vitest";
import {
  type AgentStageExecutor,
  createSessionEventRing,
  type LeaseRenewal,
  LIVE_GUIDANCE_CHARS,
  LIVE_GUIDANCE_PENDING,
  type LiveGuidance,
  memoryBlobStore,
  type Result,
  scriptedExecutor,
  type WorkerRefusal,
} from "../src/index.ts";
import { coordinatorFor, ofType } from "./dispatch-harness.ts";
import { owner, requester, reviewer, setup } from "./fixture.ts";
import {
  directoryOption,
  MAX,
  PRIYA,
  PROOF,
  RHEA,
  seedTeam,
  teamAdmin,
  VIK,
} from "./team-fixture.ts";

const sha = (n: number) => n.toString(16).padStart(40, "0");
const live = (
  message: string,
  mode: "interrupt" | "next_turn" = "next_turn",
): RunActionRequest => ({
  kind: "guide",
  message,
  live: mode,
});
const event = (seq: number): HarnessEvent =>
  ({ type: "message", seq, turn: 1, text: `line ${seq}` }) as unknown as HarnessEvent;

const guidanceOf = (r: Result<LeaseRenewal, WorkerRefusal>) => {
  if (!r.ok) throw new Error(`renewal refused: ${JSON.stringify(r.error)}`);
  return r.value.guidance ?? [];
};
const payloads = <T>(events: FactoryEvent[], type: string) =>
  ofType(events, type).map((e) => e.payload as T);
type Sent = { guidanceId: string; message: string; mode: string; stage: unknown };
type Delivered = { guidanceId: string; outcome: string; leaseId?: string };

/**
 * A ring that records every call made to it, in order, as `factory up`'s does (P2-48): P2-41's
 * ring, and `open`, which names a run's live lease before its first event.
 */
function watchedRing() {
  const ring = createSessionEventRing();
  const ended: string[] = [];
  const calls: string[] = [];
  return {
    ended,
    calls,
    ring: {
      ...ring,
      open(lease: { runId: string; leaseId: string }) {
        calls.push(`open ${lease.runId} ${lease.leaseId}`);
      },
      append(...args: Parameters<typeof ring.append>) {
        calls.push(`append ${args[0].leaseId} ${args[1].length}`);
        return ring.append(...args);
      },
      end(leaseId: string) {
        ended.push(leaseId);
        calls.push(`end ${leaseId}`);
        ring.end(leaseId);
      },
    },
  };
}

/** A solo coordinator with one remote worker holding the run's `implement` attempt. */
async function running(options: Parameters<typeof coordinatorFor>[0] = {}) {
  const watched = watchedRing();
  const c = await coordinatorFor({ ttlMs: 6_000, sessions: watched.ring, ...options });
  const alice = c.worker("alice-mbp");
  await alice.hello();
  const runId = await c.submit();
  await c.t.drain();
  const a = await alice.assigned("a-1");
  return { c, alice, runId, a, ...watched };
}

/** The events the command keyed `key` recorded, by type. */
async function recordedBy(c: Awaited<ReturnType<typeof coordinatorFor>>, key: string) {
  const ids = new Set((await c.t.engine.core.receipt(key))?.events ?? []);
  return (await c.t.events()).filter((e) => ids.has(e.id)).map((e) => e.type);
}

describe("guide with live: recorded only for a running attempt", () => {
  it("is not_applicable while no agent attempt holds a lease", async () => {
    const c = await coordinatorFor({ ttlMs: 6_000 });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    await c.t.drain();
    // Queued: the attempt waits for a worker.
    expect(await c.t.act(runId, live("Start with the parser."), requester)).toMatchObject({
      ok: false,
      error: { code: "not_applicable" },
    });
    const a = await alice.assigned("a-1");
    expect((await c.t.act(runId, live("Start with the parser."), requester)).ok).toBe(true);
    // Once the attempt has reported, nothing is running any more.
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    expect(await c.t.act(runId, live("One more thing."), requester)).toMatchObject({
      ok: false,
      error: { code: "not_applicable" },
    });
    // Without `live`, guide keeps its Phase 1 meaning: a run blocked on a failed gate.
    expect(await c.t.act(runId, { kind: "guide", message: "Try again." }, requester)).toMatchObject(
      { ok: false, error: { code: "not_applicable" } },
    );
    expect(payloads<Sent>(await c.t.events(runId), "session.guidance_sent")).toHaveLength(1);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("records the message, its mode and an id made from the action's key, once per key", async () => {
    const { c, runId, a } = await running();
    const act = (key: string, action: RunActionRequest, actor: Principal = requester) =>
      c.t.coordinator.act(runId, action, actor, key);
    expect((await act("g-1", live("  Keep the public API as it is.  ", "interrupt"))).ok).toBe(
      true,
    );
    // The same submission again lands once: the action's receipt answers it.
    expect((await act("g-1", live("  Keep the public API as it is.  ", "interrupt"))).ok).toBe(
      true,
    );
    expect((await act("g-2", live("Then add a test."))).ok).toBe(true);
    const events = await c.t.events(runId);
    const sent = ofType(events, "session.guidance_sent");
    expect(sent.map((e) => e.payload as Sent)).toEqual([
      {
        runId,
        stage: a.request.stage,
        guidanceId: expect.stringMatching(/^g_[0-9a-f]{32}$/),
        message: "Keep the public API as it is.",
        mode: "interrupt",
      },
      {
        runId,
        stage: a.request.stage,
        guidanceId: expect.stringMatching(/^g_[0-9a-f]{32}$/),
        message: "Then add a test.",
        mode: "next_turn",
      },
    ]);
    const ids = sent.map((e) => (e.payload as Sent).guidanceId);
    expect(new Set(ids).size).toBe(2);
    // By the person who sent it.
    expect(sent.map((e) => e.actor)).toEqual([
      { kind: "user", id: requester.id },
      { kind: "user", id: requester.id },
    ]);
    // The run's row keeps both, under the lease they were sent to.
    expect((await c.t.view(runId)).guidance).toMatchObject([
      { guidanceId: ids[0], leaseId: a.lease.leaseId, mode: "interrupt", from: requester },
      { guidanceId: ids[1], leaseId: a.lease.leaseId, mode: "next_turn", from: requester },
    ]);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("refuses an empty message, one over 4,000 characters, and an unknown mode", async () => {
    const { c, runId } = await running();
    expect(await c.t.act(runId, live("   "), requester)).toMatchObject({
      ok: false,
      error: { code: "reason_required" },
    });
    expect(
      await c.t.act(runId, live("x".repeat(LIVE_GUIDANCE_CHARS + 1)), requester),
    ).toMatchObject({ ok: false, error: { code: "invalid_decision" } });
    expect(
      await c.t.act(
        runId,
        { kind: "guide", message: "Now.", live: "at_once" } as unknown as RunActionRequest,
        requester,
      ),
    ).toMatchObject({ ok: false, error: { code: "invalid_decision" } });
    expect((await c.t.act(runId, live("x".repeat(LIVE_GUIDANCE_CHARS)), requester)).ok).toBe(true);
    const sent = payloads<Sent>(await c.t.events(runId), "session.guidance_sent");
    expect(sent.map((s) => s.message.length)).toEqual([LIVE_GUIDANCE_CHARS]);
  });

  it("is sent only by the run's steerers", async () => {
    const { c, runId } = await running();
    // Solo mode: the requester, whoever started the run, or the owner. A reviewer is none.
    expect(await c.t.act(runId, live("As a reviewer."), reviewer)).toMatchObject({
      ok: false,
      error: { code: "not_eligible" },
    });
    expect((await c.t.act(runId, live("As the owner."), owner)).ok).toBe(true);
    // An agent or a system actor never guides a session: only a person acts on a run.
    expect(
      await c.t.act(runId, live("As the agent."), { kind: "bot", id: "factory-agent" }),
    ).toMatchObject({ ok: false, error: { code: "not_eligible" } });
    expect(payloads<Sent>(await c.t.events(runId), "session.guidance_sent")).toHaveLength(1);
  });

  it("stops taking more once sixteen wait under one lease", async () => {
    const { c, alice, runId, a } = await running();
    for (let i = 0; i < LIVE_GUIDANCE_PENDING; i++)
      expect((await c.t.act(runId, live(`Note ${i}.`), requester)).ok).toBe(true);
    expect(await c.t.act(runId, live("One too many."), requester)).toMatchObject({
      ok: false,
      error: { code: "not_applicable" },
    });
    // Once the worker has reported some delivered, more is taken again.
    const waiting = guidanceOf(await alice.renew(a.lease.fence));
    expect(waiting).toHaveLength(LIVE_GUIDANCE_PENDING);
    const first = waiting[0]?.id ?? "";
    expect(
      await alice.live.guidanceDelivered?.(alice.node, a.lease.fence, [
        { id: first, outcome: "next_turn" },
      ]),
    ).toEqual({ ok: true, value: { recorded: 1 } });
    expect((await c.t.act(runId, live("Now it fits."), requester)).ok).toBe(true);
  });
});

describe("delivery: on renewals, reported once", () => {
  it("carries undelivered guidance on every renewal until its delivery is reported", async () => {
    const { c, alice, runId, a } = await running();
    expect(guidanceOf(await alice.renew(a.lease.fence))).toEqual([]);
    c.clock.now += 1_000;
    expect((await c.t.act(runId, live("Keep the public API.", "interrupt"), requester)).ok).toBe(
      true,
    );
    c.clock.now += 1_000;
    expect((await c.t.act(runId, live("Then add a test."), requester)).ok).toBe(true);
    const [first, second] = payloads<Sent>(await c.t.events(runId), "session.guidance_sent");
    const carried = guidanceOf(await alice.renew(a.lease.fence));
    expect(carried).toEqual([
      {
        id: first?.guidanceId,
        message: "Keep the public API.",
        from: requester,
        mode: "interrupt",
        at: "2026-11-27T10:00:01.000Z",
      },
      {
        id: second?.guidanceId,
        message: "Then add a test.",
        from: requester,
        mode: "next_turn",
        at: "2026-11-27T10:00:02.000Z",
      },
    ]);
    // A lost answer loses nothing: the next renewal carries the same guidance again.
    expect(guidanceOf(await alice.renew(a.lease.fence))).toEqual(carried);
    const delivered = alice.live.guidanceDelivered;
    if (!delivered) throw new Error("the dispatcher has no guidanceDelivered");
    expect(
      await delivered(alice.node, a.lease.fence, [
        { id: first?.guidanceId ?? "", outcome: "interrupted" },
      ]),
    ).toEqual({ ok: true, value: { recorded: 1 } });
    // Only what is still waiting rides on the next renewal.
    expect(guidanceOf(await alice.renew(a.lease.fence)).map((g) => g.id)).toEqual([
      second?.guidanceId,
    ]);
    // The same report again gets its first answer and records nothing more; a report that names
    // it again beside the other records only the other; one never sent is passed over.
    expect(
      await delivered(alice.node, a.lease.fence, [
        { id: first?.guidanceId ?? "", outcome: "interrupted" },
      ]),
    ).toEqual({ ok: true, value: { recorded: 1 } });
    expect(
      await delivered(alice.node, a.lease.fence, [
        { id: first?.guidanceId ?? "", outcome: "next_turn" },
        { id: second?.guidanceId ?? "", outcome: "next_turn" },
        { id: "g_never_sent", outcome: "injected" },
      ]),
    ).toEqual({ ok: true, value: { recorded: 1 } });
    expect(guidanceOf(await alice.renew(a.lease.fence))).toEqual([]);
    const events = await c.t.events(runId);
    expect(payloads<Delivered>(events, "session.guidance_delivered")).toEqual([
      {
        runId,
        stage: a.request.stage,
        guidanceId: first?.guidanceId,
        outcome: "interrupted",
        leaseId: a.lease.leaseId,
      },
      {
        runId,
        stage: a.request.stage,
        guidanceId: second?.guidanceId,
        outcome: "next_turn",
        leaseId: a.lease.leaseId,
      },
    ]);
    expect((await c.t.view(runId)).guidance).toBeUndefined();
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("is fenced: another worker's report, a malformed one and one after the lease are refused", async () => {
    const { c, alice, runId, a } = await running();
    const bob = c.worker("bob-mbp");
    await bob.hello();
    expect((await c.t.act(runId, live("Keep the public API."), requester)).ok).toBe(true);
    const id = guidanceOf(await alice.renew(a.lease.fence))[0]?.id ?? "";
    // Another worker can't report under Alice's lease, with her fence or with its own name in it.
    expect(
      await bob.live.guidanceDelivered?.(bob.node, a.lease.fence, [{ id, outcome: "next_turn" }]),
    ).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    expect(
      await bob.live.guidanceDelivered?.(bob.node, { ...a.lease.fence, holder: bob.node }, [
        { id, outcome: "next_turn" },
      ]),
    ).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    // The coordinator's own outcome isn't the worker's to report, and a report validates.
    for (const bad of [
      [{ id, outcome: "not_delivered" }],
      [{ id: "", outcome: "next_turn" }],
      [{ outcome: "next_turn" }],
      "everything",
      Array.from({ length: 65 }, (_, i) => ({ id: `g_${i}`, outcome: "next_turn" })),
    ])
      expect(
        await alice.live.guidanceDelivered?.(alice.node, a.lease.fence, bad as never),
      ).toMatchObject({ ok: false, error: { code: "invalid_report" } });
    expect(payloads<Delivered>(await c.t.events(runId), "session.guidance_delivered")).toEqual([]);
    // The lease ends with the attempt's report: a delivery reported after it records nothing.
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    expect(
      await alice.live.guidanceDelivered?.(alice.node, a.lease.fence, [
        { id, outcome: "next_turn" },
      ]),
    ).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    expect(payloads<Delivered>(await c.t.events(runId), "session.guidance_delivered")).toEqual([
      expect.objectContaining({ guidanceId: id, outcome: "not_delivered" }),
    ]);
  });

  it("answers a delivery report that landed with its first answer, even after the lease ended", async () => {
    const { c, alice, runId, a } = await running();
    expect((await c.t.act(runId, live("Keep the public API."), requester)).ok).toBe(true);
    const id = guidanceOf(await alice.renew(a.lease.fence))[0]?.id ?? "";
    const report = [{ id, outcome: "next_turn" as const }];
    expect(await alice.live.guidanceDelivered?.(alice.node, a.lease.fence, report)).toEqual({
      ok: true,
      value: { recorded: 1 },
    });
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    // The worker never saw the answer and sends it again: receipt first, as a report's.
    expect(await alice.live.guidanceDelivered?.(alice.node, a.lease.fence, report)).toEqual({
      ok: true,
      value: { recorded: 1 },
    });
    expect(
      payloads<Delivered>(await c.t.events(runId), "session.guidance_delivered").map(
        (d) => d.outcome,
      ),
    ).toEqual(["next_turn"]);
  });
});

describe("the coordinator's own worker", () => {
  it("gets the same guidance through the in-process service, and its executor's outcome is recorded", async () => {
    const blobs = memoryBlobStore();
    const scripted = scriptedExecutor({ blobs });
    const got: LiveGuidance[] = [];
    let running!: () => void;
    const started = new Promise<void>((resolve) => {
      running = resolve;
    });
    // An executor that takes guidance as P2-41's does: a listener on the attempt's live
    // session, told on a heartbeat's renewal, which reports what it did with each.
    const executor: AgentStageExecutor = {
      async run(request, hooks) {
        if (request.stage.id !== "implement") return scripted.run(request, hooks);
        hooks.session?.onGuidance((guidance) => {
          got.push(guidance);
          hooks.session?.delivered({ id: guidance.id, outcome: "interrupted" });
        });
        running();
        const until = Date.now() + 10_000;
        while (got.length === 0 && !hooks.signal.aborted && Date.now() < until) {
          if (!(await hooks.heartbeat())) break;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return scripted.run(request, hooks);
      },
    };
    const t = await setup({ blobs, scheduler: { executor } });
    const runId = await t.submit();
    const draining = t.drain();
    await started;
    expect((await t.act(runId, live("Keep the public API.", "interrupt"), requester)).ok).toBe(
      true,
    );
    await draining;
    expect(got).toEqual([
      expect.objectContaining({
        message: "Keep the public API.",
        mode: "interrupt",
        from: requester,
      }),
    ]);
    const events = await t.events(runId);
    expect(payloads<Sent>(events, "session.guidance_sent")).toHaveLength(1);
    expect(payloads<Delivered>(events, "session.guidance_delivered")).toEqual([
      expect.objectContaining({ guidanceId: got[0]?.id, outcome: "interrupted" }),
    ]);
    // The attempt went on to submit, and the run to its review, as an unguided one does.
    expect((await t.view(runId)).status).toBe("awaiting_approval");
    expect((await t.checkLog()).matches).toBe(true);
  }, 20_000);
});

describe("not_delivered: recorded in the transaction that ends the lease", () => {
  /** Guidance waiting under the run's lease, and what recorded its `not_delivered`. */
  async function waiting() {
    const s = await running();
    expect((await s.c.t.act(s.runId, live("Keep the public API."), requester)).ok).toBe(true);
    const id =
      payloads<Sent>(await s.c.t.events(s.runId), "session.guidance_sent")[0]?.guidanceId ?? "";
    const outcomes = async () =>
      payloads<Delivered>(await s.c.t.events(s.runId), "session.guidance_delivered");
    return { ...s, id, outcomes };
  }
  const notDelivered = (s: { id: string; a: { lease: { leaseId: string } } }) => [
    expect.objectContaining({
      guidanceId: s.id,
      outcome: "not_delivered",
      leaseId: s.a.lease.leaseId,
    }),
  ];

  it("at the attempt's report", async () => {
    const s = await waiting();
    const { c, alice, a } = s;
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    expect(await s.outcomes()).toEqual(notDelivered(s));
    const types = await recordedBy(c, `outcome:${a.lease.leaseId}`);
    expect(types.slice(0, 2)).toEqual(["lease.released", "session.guidance_delivered"]);
    expect((await c.t.view(s.runId)).guidance).toBeUndefined();
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("at a hand-back", async () => {
    const s = await waiting();
    const { c, alice, a } = s;
    expect((await alice.release(a.lease.fence)).ok).toBe(true);
    expect(await s.outcomes()).toEqual(notDelivered(s));
    expect(await recordedBy(c, `release:${a.lease.leaseId}`)).toEqual([
      "lease.released",
      "session.guidance_delivered",
    ]);
    // The attempt is offered again; its next lease carries none of the old lease's guidance.
    const again = await alice.assigned("a-2");
    expect(guidanceOf(await alice.renew(again.lease.fence))).toEqual([]);
    expect(await s.outcomes()).toHaveLength(1);
  });

  it("at an expiry, and once only when the attempt is reclaimed", async () => {
    const s = await waiting();
    const { c, alice, a } = s;
    c.clock.now += 7_000;
    await c.sweep();
    expect(await s.outcomes()).toEqual(notDelivered(s));
    expect(await recordedBy(c, `stall:${a.lease.leaseId}`)).toEqual(
      expect.arrayContaining(["lease.expired", "session.guidance_delivered"]),
    );
    const again = await alice.assigned("a-2");
    expect(again.lease.leaseId).not.toBe(a.lease.leaseId);
    expect(guidanceOf(await alice.renew(again.lease.fence))).toEqual([]);
    await c.sweep();
    expect(await s.outcomes()).toHaveLength(1);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("at a cancel", async () => {
    const s = await waiting();
    const { c, alice, a, runId } = s;
    expect((await c.t.coordinator.act(runId, { kind: "cancel" }, requester, "stop")).ok).toBe(true);
    expect(await s.outcomes()).toEqual(notDelivered(s));
    const types = await recordedBy(c, `act:${runId}:stop`);
    expect(types.indexOf("session.guidance_delivered")).toBe(types.indexOf("lease.released") + 1);
    expect(types.indexOf("session.guidance_delivered")).toBeLessThan(
      types.lastIndexOf("run.status_changed"),
    );
    // The worker learns it at its next renewal; nothing more is recorded.
    expect(await alice.renew(a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "canceled" },
    });
    expect(await s.outcomes()).toHaveLength(1);
    expect((await c.t.checkLog()).matches).toBe(true);
  });
});

describe("sessionEvents: the live stream, kept only under a live fence", () => {
  it("appends a batch for the lease's watchers, and nothing for anyone else's fence", async () => {
    const { c, alice, runId, a, ring } = await running();
    const bob = c.worker("bob-mbp");
    await bob.hello();
    const seen: SessionEvent[] = [];
    const watching = ring.subscribe(
      a.lease.leaseId,
      (e) => seen.push(e),
      () => {},
    );
    expect(watching.tail).toEqual([]);
    expect(
      await alice.live.sessionEvents?.(alice.node, a.lease.fence, [event(1), event(2)]),
    ).toEqual({ ok: true, value: { accepted: 2 } });
    expect(seen.map((e) => [e.runId, e.stage, e.leaseId, e.seq])).toEqual([
      [runId, a.request.stage, a.lease.leaseId, 1],
      [runId, a.request.stage, a.lease.leaseId, 2],
    ]);
    // Another worker, with her fence or with its own name in it; a batch that doesn't validate.
    expect(await bob.live.sessionEvents?.(bob.node, a.lease.fence, [event(3)])).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
    expect(
      await bob.live.sessionEvents?.(bob.node, { ...a.lease.fence, holder: bob.node }, [event(3)]),
    ).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    expect(
      await alice.live.sessionEvents?.(alice.node, { ...a.lease.fence, epoch: 99 }, [event(3)]),
    ).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    expect(
      await alice.live.sessionEvents?.(alice.node, a.lease.fence, [{ text: "no type" }] as never),
    ).toMatchObject({ ok: false, error: { code: "invalid_report" } });
    expect(
      await alice.live.sessionEvents?.(
        alice.node,
        a.lease.fence,
        Array.from({ length: 65 }, (_, i) => event(i)),
      ),
    ).toMatchObject({ ok: false, error: { code: "invalid_report" } });
    expect(seen).toHaveLength(2);
    // Nothing of it is in the log.
    expect((await c.t.events(runId)).some((e) => e.type.startsWith("harness."))).toBe(false);
  });

  it("opens a lease's stream when its assignment is handed out, and never after it ended", async () => {
    const { c, alice, runId, a, calls } = await running();
    // Before any event: the grant alone names the run's live lease.
    expect(calls).toEqual([`open ${runId} ${a.lease.leaseId}`]);
    // A claim that finds nothing ready opens nothing, and a renewal doesn't open it again.
    expect(await alice.claim("a-idle")).toEqual({ ok: true, value: null });
    expect((await alice.renew(a.lease.fence)).ok).toBe(true);
    expect(await alice.live.sessionEvents?.(alice.node, a.lease.fence, [event(1)])).toEqual({
      ok: true,
      value: { accepted: 1 },
    });
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    const whole = [
      `open ${runId} ${a.lease.leaseId}`,
      `append ${a.lease.leaseId} 1`,
      `end ${a.lease.leaseId}`,
    ];
    expect(calls).toEqual(whole);
    // Whatever the lease's worker sends afterwards reaches the ring in no form: an append or an
    // open after `end` would register the lease again.
    expect(await alice.live.sessionEvents?.(alice.node, a.lease.fence, [event(2)])).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    expect((await alice.renew(a.lease.fence)).ok).toBe(false);
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    await c.sweep();
    expect(calls.filter((call) => !call.startsWith("end "))).toEqual(whole.slice(0, 2));
    expect(calls.some((call) => call.startsWith("end ") && call !== whole[2])).toBe(false);
  });

  it("opens each lease of a reclaimed attempt, and none again after a restart", async () => {
    const { c, alice, runId, a, calls } = await running();
    c.clock.now += 7_000;
    await c.sweep();
    const again = await alice.assigned("a-2");
    expect(calls).toEqual([
      `open ${runId} ${a.lease.leaseId}`,
      `end ${a.lease.leaseId}`,
      `open ${runId} ${again.lease.leaseId}`,
    ]);
    // A restart inside the lease grants nothing, so it opens nothing: the lease's next batch
    // names it to the new process's ring.
    await c.restart();
    await alice.hello();
    expect((await alice.renew(again.lease.fence)).ok).toBe(true);
    expect(calls).toHaveLength(3);
    expect(await alice.live.sessionEvents?.(alice.node, again.lease.fence, [event(1)])).toEqual({
      ok: true,
      value: { accepted: 1 },
    });
    expect(calls.at(-1)).toBe(`append ${again.lease.leaseId} 1`);
  });

  it("hands out the assignment even when the ring's open throws", async () => {
    const errors: unknown[] = [];
    const ring = {
      ...createSessionEventRing(),
      open() {
        throw new Error("the ring is broken");
      },
    };
    const c = await coordinatorFor({ ttlMs: 6_000, sessions: ring });
    c.errors.length = 0;
    const alice = c.worker("alice-mbp");
    await alice.hello();
    await c.submit();
    await c.t.drain();
    const a = await alice.assigned("a-1");
    expect(a.lease.leaseId).toMatch(/:g1e1$/);
    errors.push(...c.errors);
    expect(String(errors[0])).toContain("the ring is broken");
  });

  it("without a ring, keeps nothing and says so", async () => {
    const c = await coordinatorFor({ ttlMs: 6_000 });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    await c.submit();
    await c.t.drain();
    const a = await alice.assigned("a-1");
    expect(await alice.live.sessionEvents?.(alice.node, a.lease.fence, [event(1)])).toEqual({
      ok: true,
      value: { accepted: 0 },
    });
  });

  /** A watcher of the run's lease: whether its stream ended, and what it saw. */
  async function watched() {
    const s = await running();
    let over = false;
    const seen: SessionEvent[] = [];
    s.ring.subscribe(
      s.a.lease.leaseId,
      (e) => seen.push(e),
      () => {
        over = true;
      },
    );
    const send = (seq: number) =>
      s.alice.live.sessionEvents?.(s.alice.node, s.a.lease.fence, [event(seq)]);
    expect(await send(1)).toEqual({ ok: true, value: { accepted: 1 } });
    return { ...s, seen, send, over: () => over };
  }
  const refusedStale = { ok: false, error: { code: "stale_fence" } };

  it("ends the stream at the attempt's report", async () => {
    const s = await watched();
    const { c, alice, a } = s;
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    expect(s.over()).toBe(true);
    expect(s.ended).toEqual([a.lease.leaseId]);
    expect(await s.send(2)).toMatchObject(refusedStale);
    expect(s.seen).toHaveLength(1);
  });

  it("ends the stream at a hand-back", async () => {
    const s = await watched();
    expect((await s.alice.release(s.a.lease.fence)).ok).toBe(true);
    expect(s.over()).toBe(true);
    expect(s.ended).toEqual([s.a.lease.leaseId]);
    expect(await s.send(2)).toMatchObject(refusedStale);
  });

  it("ends the stream at an expiry, and a reclaimed attempt streams under its new lease", async () => {
    const s = await watched();
    const { c, alice, a, ring } = s;
    c.clock.now += 7_000;
    // The lease ran out: a batch under it is refused before the sweep has recorded the stall.
    expect(await s.send(2)).toMatchObject(refusedStale);
    await c.sweep();
    expect(s.over()).toBe(true);
    expect(s.ended).toContain(a.lease.leaseId);
    const again = await alice.assigned("a-2");
    const seen: SessionEvent[] = [];
    ring.subscribe(
      again.lease.leaseId,
      (e) => seen.push(e),
      () => {},
    );
    expect(await alice.live.sessionEvents?.(alice.node, again.lease.fence, [event(1)])).toEqual({
      ok: true,
      value: { accepted: 1 },
    });
    // The old lease's fence still appends nothing, to either stream.
    expect(await s.send(3)).toMatchObject(refusedStale);
    expect(seen.map((e) => e.leaseId)).toEqual([again.lease.leaseId]);
    expect(s.seen).toHaveLength(1);
    expect(s.ended).not.toContain(again.lease.leaseId);
  });

  it("ends the stream at a cancel: a batch after it appends nothing, and the sweep ends it", async () => {
    const s = await watched();
    const { c, runId } = s;
    expect((await c.t.act(runId, { kind: "cancel" }, requester)).ok).toBe(true);
    // The lease's row is still live, but the attempt is no longer the run's.
    expect(await s.send(2)).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "canceled" },
    });
    expect(s.seen).toHaveLength(1);
    await c.sweep();
    expect(s.over()).toBe(true);
    expect(s.ended).toContain(s.a.lease.leaseId);
    expect(await s.send(3)).toMatchObject(refusedStale);
    expect(s.seen).toHaveLength(1);
  });

  it("ends the stream of a lease the sweep closes after a restart", async () => {
    const s = await watched();
    const { c, a } = s;
    // The coordinator stops; the lease runs out while it is down.
    c.clock.now += 7_000;
    expect(s.ended).toEqual([]);
    await c.restart();
    // Its new process holds the same ring option; the startup sweep closes the lease and ends it.
    expect(s.ended).toEqual([a.lease.leaseId]);
    expect(s.over()).toBe(true);
    expect((await c.dispatcher.lease(a.lease.leaseId))?.closed?.why).toBe("expired");
    expect(await s.send(2)).toMatchObject(refusedStale);
    expect(s.seen).toHaveLength(1);
  });
});

describe("ADR-0020 condition 4: guidance is authorised and lands once", () => {
  /** A team coordinator whose run Priya requested, held by one remote worker. */
  async function team() {
    const c = await coordinatorFor({ ttlMs: 6_000, engine: { directory: directoryOption } });
    await seedTeam(c.t.engine);
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit({ requester: PRIYA });
    await c.t.drain();
    const a = await alice.assigned("a-1");
    const act = (
      key: string,
      action: RunActionRequest,
      actor: Principal,
      proof?: (typeof PROOF)[keyof typeof PROOF],
    ) =>
      c.t.coordinator.act(runId, action, actor, key, {
        channel: "web",
        ...(proof ? { authenticatedBy: proof } : {}),
      });
    return { c, alice, runId, a, act };
  }

  it("refuses a viewer's live guidance, an approver's, and any that carries no proof", async () => {
    const { c, runId, act } = await team();
    for (const [who, proof] of [
      [VIK, PROOF.vik],
      [RHEA, PROOF.rhea],
    ] as const)
      expect(await act(`as-${who.id}`, live("Do it my way."), who, proof)).toMatchObject({
        ok: false,
        error: {
          code: "not_eligible",
          message: "Your role doesn't allow this action on this run.",
        },
      });
    // The requester's own guidance without the proof of who sent it, or with someone else's.
    expect(await act("no-proof", live("Do it my way."), PRIYA)).toMatchObject({
      ok: false,
      error: { code: "not_eligible" },
    });
    expect(await act("wrong-proof", live("Do it my way."), PRIYA, PROOF.vik)).toMatchObject({
      ok: false,
      error: { code: "not_eligible" },
    });
    expect(payloads<Sent>(await c.t.events(runId), "session.guidance_sent")).toEqual([]);
    // A maintainer steers any run.
    expect((await act("as-max", live("Mind the migration."), MAX, PROOF.max)).ok).toBe(true);
    expect(ofType(await c.t.events(runId), "session.guidance_sent").map((e) => e.actor)).toEqual([
      { kind: "user", id: MAX.id },
    ]);
  });

  it("checks the sender in the action's own transaction: a role revoked meanwhile sends nothing", async () => {
    const { c, runId, act } = await team();
    const admin = teamAdmin(c.t.engine);
    // The decider would take it now.
    const before = await c.t.engine.preview(
      runId,
      {
        type: "action",
        action: live("Mind the migration."),
        actor: MAX,
        authenticatedBy: PROOF.max,
      },
      { kind: "user", id: MAX.id },
    );
    expect("facts" in before).toBe(true);
    await admin({ kind: "set_roles", id: MAX.id, roles: ["viewer"] });
    expect(await act("as-max", live("Mind the migration."), MAX, PROOF.max)).toMatchObject({
      ok: false,
      error: { code: "not_eligible" },
    });
    expect(payloads<Sent>(await c.t.events(runId), "session.guidance_sent")).toEqual([]);
  });

  it("records a requester's once per key, delivers it once, and records its outcome once, across a worker retry and a coordinator restart", async () => {
    const { c, alice, runId, a, act } = await team();
    const send = () => act("g-1", live("Keep the public API.", "interrupt"), PRIYA, PROOF.priya);
    expect((await send()).ok).toBe(true);
    // The browser retries the submission under its key: one guidance.
    expect((await send()).ok).toBe(true);
    const sent = payloads<Sent>(await c.t.events(runId), "session.guidance_sent");
    expect(sent).toHaveLength(1);
    const id = sent[0]?.guidanceId ?? "";

    // What the worker hands its executor: each id once, however often a renewal carries it.
    const handed: string[] = [];
    const receive = (r: Result<LeaseRenewal, WorkerRefusal>) => {
      for (const g of guidanceOf(r)) if (!handed.includes(g.id)) handed.push(g.id);
    };
    const first = await alice.renew(a.lease.fence);
    // The directory names the sender for the agent.
    expect(guidanceOf(first)).toEqual([
      expect.objectContaining({ id, from: PRIYA, fromName: "Priya Patel", mode: "interrupt" }),
    ]);
    receive(first);
    // The worker's renewal is retried (its answer was lost): the same guidance, the same id.
    receive(await alice.renew(a.lease.fence));

    // The coordinator restarts before the delivery is reported. The lease is still live, and the
    // guidance is still waiting under it: the next renewal carries it again.
    await c.restart();
    await alice.hello();
    const afterRestart = await alice.renew(a.lease.fence);
    expect(guidanceOf(afterRestart).map((g) => g.id)).toEqual([id]);
    receive(afterRestart);
    // Even the submission's retry after the restart is still that one guidance.
    expect((await send()).ok).toBe(true);
    expect(handed).toEqual([id]);

    // The executor took it once; the worker reports it, and retries the report after a restart.
    const report = [{ id, outcome: "interrupted" as const }];
    expect(await alice.live.guidanceDelivered?.(alice.node, a.lease.fence, report)).toEqual({
      ok: true,
      value: { recorded: 1 },
    });
    await c.restart();
    await alice.hello();
    expect(await alice.live.guidanceDelivered?.(alice.node, a.lease.fence, report)).toEqual({
      ok: true,
      value: { recorded: 1 },
    });
    receive(await alice.renew(a.lease.fence));
    expect(handed).toEqual([id]);

    const events = await c.t.events(runId);
    expect(payloads<Sent>(events, "session.guidance_sent")).toHaveLength(1);
    expect(payloads<Delivered>(events, "session.guidance_delivered")).toEqual([
      {
        runId,
        stage: a.request.stage,
        guidanceId: id,
        outcome: "interrupted",
        leaseId: a.lease.leaseId,
      },
    ]);
    // The attempt's report ends the lease with nothing waiting: no `not_delivered` follows.
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    expect(payloads<Delivered>(await c.t.events(runId), "session.guidance_delivered")).toHaveLength(
      1,
    );
    expect((await c.t.checkLog()).matches).toBe(true);
  });
});

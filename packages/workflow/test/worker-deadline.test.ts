/**
 * The worker's own lease deadline on two clocks (ADR-0014 condition 3): a delayed first claim, a
 * retried claim, failing renewals, a simulated sleep, a wall clock set back, and renewal replies
 * out of order; then the runner acting on it, against a fake `WorkerService`.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fence } from "@agentrail/core";
import { describe, expect, it } from "vitest";
import {
  type AgentStageOutcome,
  type AttemptAssignment,
  createWorkerRunner,
  fileOutbox,
  type Instant,
  leaseDeadline,
  leaseMargin,
  memoryOutbox,
  type Result,
  type WorkerRefusal,
  type WorkerService,
} from "../src/index.ts";

const TTL = 60_000;
const at = (wall: number, mono = wall): Instant => ({ wall, mono });
const lease = (remainingMs = TTL) => ({ ttlMs: TTL, remainingMs });

describe("the lease deadline", () => {
  it("runs from the first send of the claim id, so a delayed reply doesn't extend it", () => {
    expect(leaseMargin(TTL)).toBe(6_000);
    // The claim went out at 0; its answer took 40 s to arrive.
    const d = leaseDeadline(lease(), at(0), at(0));
    expect(d.passed(at(40_000))).toBe(false);
    expect(d.passed(at(53_999))).toBe(false);
    expect(d.passed(at(54_000))).toBe(true);
    // An answer arriving after its own deadline: the runner releases it unrun.
    expect(leaseDeadline(lease(), at(0), at(0)).passed(at(55_000))).toBe(true);
  });

  it("takes the earlier of the first send plus the TTL and a retry's send plus the time left", () => {
    // The first answer was lost; the retry went out at 20 s and was told 40 s were left.
    expect(leaseDeadline(lease(40_000), at(0), at(20_000)).deadline).toEqual(at(54_000));
    // The coordinator says less is left than the worker reckons: the earlier wins.
    expect(leaseDeadline(lease(30_000), at(0), at(20_000)).deadline).toEqual(at(44_000));
  });

  it("stays put while renewals fail, and moves only on a reply to the latest renewal", () => {
    const d = leaseDeadline(lease(), at(0), at(0));
    d.sent(at(20_000));
    // No reply: the deadline doesn't move.
    expect(d.passed(at(54_000))).toBe(true);
    const e = leaseDeadline(lease(), at(0), at(0));
    const first = e.sent(at(20_000));
    const second = e.sent(at(40_000));
    // The older renewal's reply arrives after the newer one's: it can't move the deadline back.
    expect(e.renewed(second, at(41_000))).toBe(true);
    expect(e.deadline).toEqual(at(94_000));
    expect(e.renewed(first, at(42_000))).toBe(false);
    expect(e.deadline).toEqual(at(94_000));
    // And arriving first, a reply to a superseded renewal counts for nothing.
    const f = leaseDeadline(lease(), at(0), at(0));
    const old = f.sent(at(10_000));
    const latest = f.sent(at(30_000));
    expect(f.renewed(old, at(31_000))).toBe(false);
    expect(f.deadline).toEqual(at(54_000));
    expect(f.renewed(latest, at(32_000))).toBe(true);
    expect(f.deadline).toEqual(at(84_000));
  });

  it("stays within a renewal that gave less than the TTL, near the attempt's hard cap", () => {
    const d = leaseDeadline(lease(), at(0), at(0));
    // The coordinator's lease reaches its cap 30 s after this renewal: its reply says so.
    const n = d.sent(at(20_000));
    expect(d.renewed(n, at(21_000), 30_000)).toBe(true);
    expect(d.deadline).toEqual(at(44_000));
    // A full renewal still gives the TTL, and a reply can never give more.
    const m = d.sent(at(30_000));
    expect(d.renewed(m, at(31_000), 120_000)).toBe(true);
    expect(d.deadline).toEqual(at(84_000));
  });

  it("ignores a renewal reply that arrives after the deadline", () => {
    const d = leaseDeadline(lease(), at(0), at(0));
    const n = d.sent(at(50_000));
    expect(d.renewed(n, at(55_000))).toBe(false);
    expect(d.passed(at(55_000))).toBe(true);
  });

  it("stops after a sleep, on the wall clock, though the monotonic clock paused", () => {
    const d = leaseDeadline(lease(), at(0), at(0));
    // macOS pauses the monotonic clock while a laptop sleeps; the wall clock runs on.
    expect(d.passed({ wall: 300_000, mono: 10_000 })).toBe(true);
  });

  it("is still bounded by the monotonic clock when the wall clock is set back", () => {
    const d = leaseDeadline(lease(), at(1_000_000, 0), at(1_000_000, 0));
    expect(d.passed({ wall: 1_000_000 - 3_600_000, mono: 30_000 })).toBe(false);
    expect(d.passed({ wall: 1_000_000 - 3_600_000, mono: 54_000 })).toBe(true);
  });

  it("keeps a margin no larger than half a short TTL", () => {
    expect(leaseMargin(1_000)).toBe(500);
    expect(leaseMargin(600_000)).toBe(60_000);
  });
});

const fence: Fence = { stream: "run:r_1", holder: "alice-mbp", epoch: 1, generation: 1 };

/** A scripted coordinator: the test decides what each call answers, and when. */
function fakeService(clocks: { wall: number; mono: number }) {
  const calls: string[] = [];
  let claimed = false;
  const service: WorkerService & {
    renewAnswer: Result<unknown, WorkerRefusal>;
    reportAnswer: Result<unknown, WorkerRefusal>;
    loseClaims: number;
  } = {
    renewAnswer: { ok: true, value: { leaseId: "r_1:implement:1:g1e1", expiresAt: 0, ttlMs: TTL } },
    reportAnswer: { ok: true, value: { leaseId: "r_1:implement:1:g1e1", duplicate: false } },
    loseClaims: 0,
    async hello() {
      calls.push("hello");
      return {
        ok: true,
        value: {
          coordinator: "mini",
          epoch: 1,
          pools: ["local"],
          tags: [],
          leaseTtlMs: TTL,
          heartbeatMs: 20_000,
          serverTime: clocks.wall,
        },
      };
    },
    async claim(_w, claim) {
      calls.push(`claim:${claim.claimId}`);
      if (claimed) return { ok: true, value: null };
      if (service.loseClaims > 0) {
        service.loseClaims -= 1;
        return { ok: false, error: { code: "unavailable", message: "the answer was lost" } };
      }
      claimed = true;
      const assignment = {
        claimId: claim.claimId,
        lease: {
          leaseId: "r_1:implement:1:g1e1",
          fence,
          expiresAt: clocks.wall + TTL,
          ttlMs: TTL,
          remainingMs: calls.filter((c) => c.startsWith("claim")).length > 1 ? 45_000 : TTL,
          heartbeatMs: 20_000,
        },
        request: { runId: "r_1", stage: { id: "implement", attempt: 1 }, inputs: [] },
        access: {},
      } as unknown as AttemptAssignment;
      return { ok: true, value: assignment };
    },
    async renew() {
      calls.push("renew");
      return service.renewAnswer as never;
    },
    async pushes() {
      calls.push("pushes");
      return { ok: false, error: { code: "not_allowed", message: "no session" } };
    },
    async report(_w, _f, report) {
      calls.push(`report:${report.outcome.kind}`);
      return service.reportAnswer as never;
    },
    async release() {
      calls.push("release");
      return { ok: true, value: { leaseId: "r_1:implement:1:g1e1" } };
    },
  };
  return { service, calls };
}

/** An executor that heartbeats when asked, until stopped. */
function heartbeating() {
  let beat: (() => Promise<boolean>) | undefined;
  let signal: AbortSignal | undefined;
  let finish: ((o: AgentStageOutcome) => void) | undefined;
  return {
    executor: {
      run: (_req: unknown, hooks: { heartbeat(): Promise<boolean>; signal: AbortSignal }) => {
        beat = hooks.heartbeat;
        signal = hooks.signal;
        return new Promise<AgentStageOutcome>((resolve) => {
          finish = resolve;
          hooks.signal.addEventListener("abort", () =>
            resolve({ kind: "canceled", usage: { costUsd: 0 } }),
          );
        });
      },
    },
    started: () => beat !== undefined,
    heartbeat: () => (beat as () => Promise<boolean>)(),
    aborted: () => signal?.aborted ?? false,
    finish: (o: AgentStageOutcome) => finish?.(o),
  };
}

function runnerWith(clocks: { wall: number; mono: number }) {
  const { service, calls } = fakeService(clocks);
  const agent = heartbeating();
  const fired: (() => void)[] = [];
  const outbox = memoryOutbox();
  const errors: unknown[] = [];
  const runner = createWorkerRunner({
    service,
    worker: "alice-mbp",
    executor: agent.executor as never,
    hello: {
      protocol: 1,
      version: "test",
      pools: ["local"],
      providers: ["docker"],
      harnesses: ["claude-code"],
      capacity: { agents: 1 },
    },
    clocks: { wall: () => clocks.wall, monotonic: () => clocks.mono },
    outbox,
    claimWaitMs: 0,
    newId: (() => {
      let n = 0;
      return () => `c-${++n}`;
    })(),
    timers: {
      set: (fn) => {
        fired.push(fn);
        return fired.length;
      },
      clear: () => {},
    },
    onError: (e) => errors.push(e),
  });
  const settle = async () => {
    for (let i = 0; i < 200 && runner.count() > 0; i++) await new Promise((r) => setTimeout(r, 1));
  };
  return {
    runner,
    service,
    calls,
    agent,
    outbox,
    errors,
    settle,
    fireTimers: () => {
      for (const f of fired.splice(0)) f();
    },
  };
}

describe("the worker runner's deadline", () => {
  it("uses a fresh confirmation after a long poll, preparation and handover", async () => {
    const clocks = { wall: 0, mono: 0 };
    const w = runnerWith(clocks);
    const claim = w.service.claim.bind(w.service);
    let assignment: AttemptAssignment | undefined;
    w.service.claim = async (worker, request, signal) => {
      if (assignment) {
        expect(request).toMatchObject({ claimId: assignment.claimId, waitMs: 0 });
        // The replay was checked 1 s after its send and reached the worker 1 s later.
        clocks.wall = clocks.mono = 157_000;
        return {
          ok: true,
          value: { ...assignment, lease: { ...assignment.lease, remainingMs: 59_000 } },
        };
      }
      clocks.wall = clocks.mono = 155_000; // 25 s polling, 120 s preparing, 10 s handing over
      const r = await claim(worker, request, signal);
      if (r.ok && r.value) assignment = r.value;
      return r;
    };
    expect(await w.runner.poll()).toBe(true);
    expect(w.agent.started()).toBe(true);
    const confirmedUntil = 155_000 + 59_000 - leaseMargin(TTL);
    clocks.wall = clocks.mono = confirmedUntil - 1;
    w.fireTimers();
    expect(w.agent.aborted()).toBe(false);
    clocks.wall = clocks.mono = confirmedUntil;
    w.fireTimers();
    expect(w.agent.aborted()).toBe(true);
    await w.settle();
  });

  it("releases an unrun lease when the replay arrives after the worker's deadline", async () => {
    const clocks = { wall: 0, mono: 0 };
    const w = runnerWith(clocks);
    const claim = w.service.claim.bind(w.service);
    let assignment: AttemptAssignment | undefined;
    w.service.claim = async (worker, request, signal) => {
      if (assignment) {
        clocks.wall = clocks.mono = 110_000;
        return {
          ok: true,
          value: { ...assignment, lease: { ...assignment.lease, remainingMs: 40_000 } },
        };
      }
      clocks.wall = clocks.mono = 70_000;
      const r = await claim(worker, request, signal);
      if (r.ok && r.value) assignment = r.value;
      return r;
    };
    await w.runner.poll();
    await w.settle();
    expect(w.agent.started()).toBe(false);
    expect(w.calls).toContain("release");
  });

  it("retries a lost claim with the same id and uses the time confirmed by the retry", async () => {
    const clocks = { wall: 0, mono: 0 };
    const w = runnerWith(clocks);
    w.service.loseClaims = 1;
    await w.runner.poll();
    expect(w.agent.started()).toBe(false);
    clocks.wall = clocks.mono = 20_000;
    await w.runner.poll();
    expect(w.calls.filter((c) => c.startsWith("claim"))).toEqual(["claim:c-1", "claim:c-1"]);
    expect(w.agent.started()).toBe(true);
    // The retry at 20 s confirms 45 s left, so the deadline is 59 s after subtracting the margin.
    clocks.wall = clocks.mono = 58_999;
    w.service.renewAnswer = { ok: false, error: { code: "unavailable", message: "offline" } };
    expect(await w.agent.heartbeat()).toBe(true);
    clocks.wall = clocks.mono = 59_000;
    expect(await w.agent.heartbeat()).toBe(false);
    expect(w.agent.aborted()).toBe(true);
  });

  it("keeps working through failing renewals until the deadline, then stops and reports what it has", async () => {
    const clocks = { wall: 0, mono: 0 };
    const w = runnerWith(clocks);
    await w.runner.poll();
    w.service.renewAnswer = { ok: false, error: { code: "unavailable", message: "offline" } };
    clocks.wall = clocks.mono = 30_000;
    expect(await w.agent.heartbeat()).toBe(true);
    clocks.wall = clocks.mono = 54_000;
    // The deadline timer fires: the attempt stops without waiting for a heartbeat.
    w.fireTimers();
    expect(w.agent.aborted()).toBe(true);
    w.service.reportAnswer = {
      ok: false,
      error: { code: "stale_fence", message: "ended", reason: "expired" },
    };
    await w.settle();
    expect(w.calls).toContain("report:canceled");
    // A refusal of a report from a lost lease is expected, not an error.
    expect(w.errors).toEqual([]);
  });

  it("moves the deadline on each renewal that arrives in time", async () => {
    const clocks = { wall: 0, mono: 0 };
    const w = runnerWith(clocks);
    await w.runner.poll();
    clocks.wall = clocks.mono = 40_000;
    expect(await w.agent.heartbeat()).toBe(true);
    clocks.wall = clocks.mono = 90_000;
    expect(await w.agent.heartbeat()).toBe(true);
    clocks.wall = clocks.mono = 144_000;
    expect(await w.agent.heartbeat()).toBe(false);
  });

  it("stops within the time a renewal near the hard cap gave", async () => {
    const clocks = { wall: 0, mono: 0 };
    const w = runnerWith(clocks);
    await w.runner.poll();
    // The coordinator's lease reaches its cap 20 s after this renewal (ADR-0018).
    w.service.renewAnswer = {
      ok: true,
      value: { leaseId: "r_1:implement:1:g1e1", expiresAt: 60_000, ttlMs: 20_000 },
    };
    clocks.wall = clocks.mono = 40_000;
    expect(await w.agent.heartbeat()).toBe(true);
    // 40 s + 20 s, less the 6 s margin: 54 s, not the 94 s a full TTL would give.
    clocks.wall = clocks.mono = 54_000;
    expect(await w.agent.heartbeat()).toBe(false);
  });

  it("stops at once after a sleep, by the wall clock", async () => {
    const clocks = { wall: 0, mono: 0 };
    const w = runnerWith(clocks);
    await w.runner.poll();
    clocks.wall += 600_000;
    clocks.mono += 1_000;
    w.fireTimers();
    expect(w.agent.aborted()).toBe(true);
  });

  it("is bounded by the monotonic clock when the wall clock is set back", async () => {
    const clocks = { wall: 10_000_000, mono: 0 };
    const w = runnerWith(clocks);
    await w.runner.poll();
    w.service.renewAnswer = { ok: false, error: { code: "unavailable", message: "offline" } };
    clocks.wall -= 3_600_000;
    clocks.mono = 30_000;
    expect(await w.agent.heartbeat()).toBe(true);
    clocks.mono = 54_000;
    expect(await w.agent.heartbeat()).toBe(false);
  });

  it("stops at once when a renewal is refused", async () => {
    const clocks = { wall: 0, mono: 0 };
    const w = runnerWith(clocks);
    await w.runner.poll();
    w.service.renewAnswer = {
      ok: false,
      error: { code: "stale_fence", message: "reclaimed", reason: "reclaimed" },
    };
    expect(await w.agent.heartbeat()).toBe(false);
    expect(w.agent.aborted()).toBe(true);
  });
});

describe("the coordinator a worker follows", () => {
  it("is the one its first welcome named; another answering at its address is refused", async () => {
    const clocks = { wall: 0, mono: 0 };
    const w = runnerWith(clocks);
    expect((await w.runner.hello()).ok).toBe(true);
    const hello = w.service.hello.bind(w.service);
    w.service.hello = async (worker, h) => {
      const r = await hello(worker, h);
      return r.ok ? { ok: true, value: { ...r.value, coordinator: "imposter" } } : r;
    };
    expect(await w.runner.hello()).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    expect(w.runner.welcome()).toBeUndefined();
  });
});

describe("the local outbox", () => {
  it("keeps a report while the coordinator is unreachable and sends the same bytes on reconnect", async () => {
    const clocks = { wall: 0, mono: 0 };
    const w = runnerWith(clocks);
    await w.runner.poll();
    w.service.reportAnswer = { ok: false, error: { code: "unavailable", message: "offline" } };
    w.agent.finish({ kind: "no_op", reason: "Already fixed.", usage: { costUsd: 0 } });
    await w.settle();
    const kept = await w.outbox.list();
    expect(kept).toHaveLength(1);
    w.service.reportAnswer = {
      ok: true,
      value: { leaseId: "r_1:implement:1:g1e1", duplicate: true },
    };
    await w.runner.poll();
    expect(await w.outbox.list()).toEqual([]);
    expect(w.calls.filter((c) => c === "report:no_op")).toHaveLength(2);
  });

  it("survives a worker restart on disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-p2-02-outbox-"));
    try {
      const entry = {
        leaseId: "r_1:implement:1:g1e1" as const,
        fence,
        report: {
          outcome: { kind: "no_op", reason: "x", usage: { costUsd: 0 } } as AgentStageOutcome,
        },
        lost: false,
      };
      await fileOutbox(dir).put(entry);
      const again = fileOutbox(dir);
      expect(await again.list()).toEqual([entry]);
      await again.delete(entry.leaseId);
      expect(await fileOutbox(dir).list()).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

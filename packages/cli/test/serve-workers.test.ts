/**
 * `factory up --serve-workers` and `factory worker` across processes (ADR-0014's and ADR-0018's
 * P2-20 conditions), on recorded data: the coordinator and its workers are real processes on one
 * machine, over the coordinator's Unix socket, with the stand-ins in serve-workers/support.ts.
 */
import type { RunDetailResponse } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  crossProcessHarness,
  DONE,
  eventsOf,
  type Harness,
  type Line,
} from "./serve-workers/support.ts";

let h: Harness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

const finished = (status: string) => status === "succeeded";

/** Polls the run's detail until it has finished. */
const runFinished = (harness: Harness, runId: string) =>
  harness.until(
    () => harness.detail(runId),
    (d: RunDetailResponse) => finished(d.run.status),
    `run ${runId} finished`,
    120_000,
  );

const statuses = (d: RunDetailResponse) =>
  eventsOf(d, "run.status_changed").map((e) => (e.payload as { to: string }).to);
const grantedTo = (d: RunDetailResponse) =>
  eventsOf(d, "lease.granted").map((e) => (e.payload as { worker: string }).worker);
const probeOf = (runId: string, after: number, match: (l: Line) => boolean) => (l: Line) =>
  l.event === "probe" && l.runId === runId && (l.at as number) > after && match(l);

describe("factory up --serve-workers with workers in other processes", () => {
  it("runs a labelled issue's attempt on a worker, with one pull request and one comment", async () => {
    h = await crossProcessHarness();
    await h.coordinator({ ttlMs: 6000, heartbeatMs: 1000 });
    const w = await h.worker("a");
    const issue = h.issue("Add a note");
    const runId = await h.runOf(issue.number);
    const done = await runFinished(h, runId);
    // The attempt ran on the worker, under its lease, with the lease's model token.
    expect(
      eventsOf(done, "lease.granted").map((e) => (e.payload as { worker: string }).worker),
    ).toEqual(["worker-a"]);
    expect(w.lines.find((l) => l.event === "model" && l.runId === runId)).toMatchObject({
      status: 200,
    });
    expect(h.pullsOf(runId)).toHaveLength(1);
    expect(h.doneComments(issue.number)).toHaveLength(1);
  }, 180_000);

  it("a worker killed mid-attempt: the run shows stalled, then finishes on another worker with one pull request", async () => {
    h = await crossProcessHarness();
    await h.coordinator({ ttlMs: 3000, heartbeatMs: 1000 });
    const a = await h.worker("a", "hang");
    const issue = h.issue("Survive a crash");
    const runId = await h.runOf(issue.number);
    await a.waitFor((l) => l.event === "session" && l.runId === runId, "worker a's session");
    await a.kill();
    await h.worker("b");
    const done = await runFinished(h, runId);
    expect(grantedTo(done)).toEqual(["worker-a", "worker-b"]);
    expect(eventsOf(done, "lease.expired")).toHaveLength(1);
    expect(statuses(done)).toContain("stalled");
    expect(statuses(done).at(-1)).toBe("succeeded");
    expect(h.pullsOf(runId)).toHaveLength(1);
    expect(h.doneComments(issue.number)).toHaveLength(1);
  }, 180_000);

  it("a coordinator restart with an attempt running and a comment in flight: one pull request and one comment each", async () => {
    h = await crossProcessHarness();
    const timing = { ttlMs: 12_000, heartbeatMs: 2000, monotonicScale: 100 };
    let c = await h.coordinator(timing);
    const w = await h.worker("a", "wait");
    // The first run goes through to its comment, which GitHub commits and never answers.
    const held = h.holdComment((body) => body.includes(DONE));
    const one = h.issue("First");
    const first = await h.runOf(one.number);
    await h.release(first);
    // The second run's attempt is running on the worker meanwhile.
    const two = h.issue("Second");
    const second = await h.runOf(two.number);
    await w.waitFor((l) => l.event === "session" && l.runId === second, "the second attempt");
    await held;
    // The coordinator dies with the comment in flight, and comes back within the lease's TTL.
    await c.kill();
    h.dropHeld();
    c = await h.coordinator(timing);
    const back = Date.now();
    // The running attempt's model token works again: its record outlived the coordinator.
    await w.waitFor(
      probeOf(second, back, (l) => l.model === 200),
      "the lease's model token working after the restart",
    );
    await h.release(second);
    const [d1, d2] = [await runFinished(h, first), await runFinished(h, second)];
    // The comment was delivered again after the restart, looked for its marker first, and
    // found the one GitHub had committed.
    expect(h.doneComments(one.number)).toHaveLength(1);
    const commentStarts = eventsOf(d1, "effect.started").filter((e) => {
      const p = e.payload as { effect: string; idempotencyKey: string };
      return p.effect === "github.comment" && !p.idempotencyKey.includes(":issue-status:");
    });
    expect(commentStarts.length).toBeGreaterThanOrEqual(2);
    expect(h.pullsOf(first)).toHaveLength(1);
    // The running attempt kept its lease across the restart: granted once, never expired.
    expect(grantedTo(d2)).toEqual(["worker-a"]);
    expect(eventsOf(d2, "lease.expired")).toHaveLength(0);
    expect(h.pullsOf(second)).toHaveLength(1);
    expect(h.doneComments(two.number)).toHaveLength(1);
  }, 240_000);

  it("a coordinator down longer than a lease: the worker's git session lapses on the git proxy's clock alone", async () => {
    h = await crossProcessHarness();
    const timing = { ttlMs: 3000, heartbeatMs: 1000 };
    const c = await h.coordinator(timing);
    const a = await h.worker("a", "hang");
    const issue = h.issue("Outlast the coordinator");
    const runId = await h.runOf(issue.number);
    await a.waitFor(
      probeOf(runId, 0, (l) => l.git === true && l.model === 200),
      "the lease's session and token working",
    );
    const session = String(
      (await a.waitFor((l) => l.event === "session" && l.runId === runId, "the session")).id,
    );
    const killed = Date.now();
    await c.kill();
    // The model proxy runs in the coordinator's process: it serves nothing once that stops.
    await a.waitFor(
      probeOf(runId, killed, (l) => l.model !== 200),
      "the model token refused",
    );
    // The git session works until its own expiry (the lease's, plus one TTL), then lapses on
    // the git proxy's clock, with no coordinator to revoke it.
    await a.waitFor(
      probeOf(runId, killed, (l) => l.git === true),
      "the session still working",
    );
    const lapsed = await a.waitFor(
      probeOf(runId, killed, (l) => l.git === false),
      "the session lapsed",
      30_000,
    );
    expect((lapsed.at as number) - killed).toBeLessThan(2 * timing.ttlMs + 3000);
    expect(h.proxy.sessions.get(session)).toMatchObject({ lapsed: true, closed: false });
    // Back again: the sweep records the stall, and the attempt runs again elsewhere.
    await a.kill();
    await h.coordinator(timing);
    await h.worker("b");
    const done = await runFinished(h, runId);
    expect(statuses(done)).toContain("stalled");
    expect(grantedTo(done)).toEqual(["worker-a", "worker-b"]);
    expect(h.pullsOf(runId)).toHaveLength(1);
  }, 180_000);
});

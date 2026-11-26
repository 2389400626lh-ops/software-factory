/**
 * ADR-0014's reports (H4, H7, problem 7) and the lease's access (problem 2), across the JSON
 * loopback: a worker that dies without releasing, a stale report after a reclaim, a report whose
 * reply was lost, refused reports, push evidence through a frozen session, accepted heads, and
 * grants that lapse on the enforcing fake's own clock while the coordinator is stopped.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { requestDigest } from "@agentrail/core";
import {
  type AgentStageOutcome,
  type AttemptAssignment,
  gitChangeHash,
  type ProducedArtifact,
} from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { WORKER_ROUTES } from "../src/contract.ts";
import {
  type Coordinator,
  coordinatorFor,
  shaFor,
  tick,
  type Worker,
  workerFor,
} from "./worker-harness.ts";

const ofType = (events: FactoryEvent[], type: string) => events.filter((e) => e.type === type);

async function claimed(w: Worker, id: string): Promise<AttemptAssignment> {
  const r = await w.claim(id);
  if (!r.ok || !r.value) throw new Error(`no assignment: ${JSON.stringify(r)}`);
  return r.value;
}

/** The submitted outcome the agent would report for `a`, pushing `head`. */
function submitted(
  a: AttemptAssignment,
  head: string,
  extra: Partial<ProducedArtifact["git"]> = {},
) {
  const git = {
    repo: a.request.repo.slug,
    ref: a.request.pushRef ?? "",
    baseRef: a.request.repo.baseRef,
    baseSha: a.request.repo.baseSha,
    headSha: head,
    ...extra,
  };
  const outcome: AgentStageOutcome = {
    kind: "submitted",
    artifacts: [{ name: "change", type: "git/change", hash: gitChangeHash(git), git }],
    usage: { costUsd: 0.25 },
  };
  return { outcome };
}

async function setupOne(): Promise<{ c: Coordinator; alice: Worker; bob: Worker; runId: string }> {
  const c = await coordinatorFor();
  const alice = workerFor(c, "alice-mbp");
  const bob = workerFor(c, "bob-mbp");
  await alice.hello();
  await bob.hello();
  const runId = await c.submit();
  return { c, alice, bob, runId };
}

describe("a worker that dies", () => {
  it("is reclaimed after the TTL and re-run elsewhere, once; its grants lapse on their own clocks", async () => {
    const { c, alice, bob, runId } = await setupOne();
    alice.executor.script.push("crash");
    expect(await alice.runner.poll()).toBe(true);
    const session = c.git.sessions().at(-1);
    if (!session) throw new Error("no session");
    const lease = (await c.t.view(runId)).current;
    expect(lease).toMatchObject({ kind: "agent", phase: "leased" });
    // The coordinator stops. Nothing sweeps; every grant lapses on the clock of its enforcer.
    c.clock.now += 59_000;
    expect(c.plane.allows("stable-alice-mbp", session.id)).toBe(true);
    expect(c.git.works(session.id)).toBe(true);
    c.clock.now += 1_001;
    expect(c.plane.allows("stable-alice-mbp", session.id)).toBe(false);
    // The session lasts one TTL past the lease, for a sandbox on the coordinator's host.
    expect(c.git.works(session.id)).toBe(true);
    c.clock.now += 60_000;
    expect(c.git.works(session.id)).toBe(false);
    // The coordinator is back: the stall is recorded, and bob runs the attempt again.
    await c.restart();
    await tick(c, 1);
    expect((await c.t.view(runId)).status).toBe("stalled");
    expect(await bob.runner.poll()).toBe(true);
    await bob.settle();
    await tick(c);
    const events = await c.t.events(runId);
    expect(ofType(events, "stage.completed")).toHaveLength(1);
    expect(
      ofType(events, "lease.granted").map((e) => (e.payload as { worker: string }).worker),
    ).toEqual(["alice-mbp", "bob-mbp"]);
    expect((await c.t.view(runId)).status).toBe("succeeded");
  });

  it("refuses its late report after the reclaim, and records the conflict naming both leases, once", async () => {
    const { c, alice, bob, runId } = await setupOne();
    const a = await claimed(alice, "c-1");
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", shaFor(a.request));
    c.clock.now += 61_000;
    await tick(c, 1);
    const b = await claimed(bob, "c-2");
    expect(b.lease.leaseId).not.toBe(a.lease.leaseId);
    const late = await alice.service.report(
      "alice-mbp",
      a.lease.fence,
      submitted(a, shaFor(a.request)),
    );
    expect(late).toMatchObject({ ok: false, error: { code: "stale_fence", reason: "reclaimed" } });
    const again = await alice.service.report(
      "alice-mbp",
      a.lease.fence,
      submitted(a, shaFor(a.request)),
    );
    expect(again).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    const conflicts = ofType(await c.t.events(runId), "lease.conflict_detected");
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.payload).toMatchObject({
      stage: { id: "implement", attempt: 1 },
      leaseIds: [a.lease.leaseId, b.lease.leaseId],
    });
  });
});

describe("a report", () => {
  it("whose reply was lost gets its first answer after the lease ended, compared by request", async () => {
    const { c, alice, runId } = await setupOne();
    const a = await claimed(alice, "c-1");
    const head = shaFor(a.request);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", head);
    const report = submitted(a, head);
    alice.link.lose();
    expect(await alice.service.report("alice-mbp", a.lease.fence, report)).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    expect((await c.t.view(runId)).artifacts.change).toBeDefined();
    c.clock.now += 3_600_000;
    // The same bytes: the first answer.
    expect(await alice.service.report("alice-mbp", a.lease.fence, report)).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, duplicate: true },
    });
    // The receipt holds the digest of what the worker sent, not of the command built from it.
    const receipt = await c.t.engine.core.receipt(`outcome:${a.lease.leaseId}`);
    expect(receipt?.request).toBe(
      requestDigest({ worker: "alice-mbp", fence: a.lease.fence, report }),
    );
    expect(receipt?.digest).not.toBe(receipt?.request);
    // Other bytes under the same lease are refused.
    const other = { outcome: { ...report.outcome, usage: { costUsd: 9 } } as AgentStageOutcome };
    expect(await alice.service.report("alice-mbp", a.lease.fence, other)).toMatchObject({
      ok: false,
      error: { code: "invalid_report" },
    });
    expect(ofType(await c.t.events(runId), "stage.completed")).toHaveLength(1);
  });

  it("naming a blob it didn't upload under its lease is refused", async () => {
    const { alice } = await setupOne();
    const a = await claimed(alice, "c-1");
    const report = {
      outcome: {
        kind: "no_op",
        reason: "Already fixed.",
        usage: { costUsd: 0 },
        transcript: { kind: "transcript", hash: `sha256:${"e".repeat(64)}` },
      } as AgentStageOutcome,
    };
    expect(await alice.service.report("alice-mbp", a.lease.fence, report)).toMatchObject({
      ok: false,
      error: { code: "blob_missing" },
    });
    // Uploaded under the lease, even when the coordinator already held the bytes: accepted.
    const bytes = new TextEncoder().encode("turn 1\n");
    const hash = await alice.remote(a.lease.fence).put(bytes, "application/x-ndjson");
    const uploaded = {
      outcome: { ...report.outcome, transcript: { kind: "transcript", hash } } as AgentStageOutcome,
    };
    expect(await alice.service.report("alice-mbp", a.lease.fence, uploaded)).toMatchObject({
      ok: true,
      value: { duplicate: false },
    });
  });

  it("whose git change differs from the coordinator's own in any field is refused", async () => {
    const { c, alice, runId } = await setupOne();
    const a = await claimed(alice, "c-1");
    const head = shaFor(a.request);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", head);
    for (const field of [
      { headSha: "f".repeat(40) },
      { baseRef: "release" },
      { baseSha: "c".repeat(40) },
      { ref: `refs/heads/factory/${runId}/other` },
      { repo: "acme/other" },
    ]) {
      const r = await alice.service.report("alice-mbp", a.lease.fence, submitted(a, head, field));
      expect(r, JSON.stringify(field)).toMatchObject({
        ok: false,
        error: { code: "invalid_report" },
      });
    }
    // The refused reports left the session frozen; the right one is accepted under the lease.
    expect(c.git.session(a.access.git?.id ?? "")?.frozen).toBe(true);
    expect(
      await alice.service.report("alice-mbp", a.lease.fence, submitted(a, head)),
    ).toMatchObject({
      ok: true,
    });
    const change = (await c.t.view(runId)).artifacts.change;
    expect(change?.git?.commit).toBe(head);
  });
});

describe("push evidence", () => {
  it("refuses and records a push after the freeze; it never becomes the expected head", async () => {
    const { c, alice, runId } = await setupOne();
    const a = await claimed(alice, "c-1");
    const session = a.access.git?.id ?? "";
    const ref = a.request.pushRef ?? "";
    const first = shaFor(a.request);
    c.git.push(session, ref, first);
    // A refused report freezes the session first.
    const missing = {
      outcome: {
        kind: "no_op",
        reason: "x",
        usage: { costUsd: 0 },
        transcript: { kind: "transcript", hash: `sha256:${"e".repeat(64)}` },
      } as AgentStageOutcome,
    };
    expect((await alice.service.report("alice-mbp", a.lease.fence, missing)).ok).toBe(false);
    const late = c.git.push(session, ref, "d".repeat(40));
    expect(late).toMatchObject({ ok: true, value: { accepted: false, reason: "frozen" } });
    const evidence = await alice.service.pushes("alice-mbp", a.lease.fence);
    expect(evidence).toMatchObject({ ok: true, value: { frozen: true, sessionId: session } });
    expect(evidence.ok && evidence.value.pushes.map((p) => p.accepted)).toEqual([true, false]);
    expect(
      await alice.service.report("alice-mbp", a.lease.fence, submitted(a, "d".repeat(40))),
    ).toMatchObject({ ok: false, error: { code: "invalid_report" } });
    expect(
      await alice.service.report("alice-mbp", a.lease.fence, submitted(a, first)),
    ).toMatchObject({
      ok: true,
    });
    expect((await c.t.view(runId)).artifacts.change?.git?.commit).toBe(first);
  });

  it("accepts a resumed attempt that pushed nothing against the run's accepted head", async () => {
    const { c, alice, bob, runId } = await setupOne();
    const head = "a1".repeat(20);
    // Attempt 1 saves its work (a push) and asks a question.
    alice.executor.script.push({ question: "Which branch?", push: head });
    await alice.runner.poll();
    await alice.settle();
    await tick(c, 1);
    let v = await c.t.view(runId);
    if (v.current.kind !== "question")
      throw new Error(`expected a question, got ${v.current.kind}`);
    const accepted = await c.t.scheduler.workers.acceptedHead(
      runId,
      `refs/heads/factory/${runId}/implement`,
    );
    expect(accepted).toMatchObject({ sha: head, push: { newSha: head, accepted: true } });
    await c.t.act(
      runId,
      { kind: "answer", questionId: v.current.questionId, text: "main" },
      v.workItem.requester,
    );
    // Attempt 2 runs on bob, who never held the session's state: he reads the resume archive
    // from the coordinator under his lease. His agent made no new commit: no push in his session.
    bob.executor.script.push({ unchanged: head });
    await bob.runner.poll();
    await bob.settle();
    await tick(c, 1);
    v = await c.t.view(runId);
    expect(bob.errors).toEqual([]);
    const resumed = bob.executor.requests[0];
    expect(resumed?.resume?.stateArchive?.hash).toMatch(/^sha256:/);
    expect(await bob.local.get(resumed?.resume?.stateArchive?.hash ?? "")).not.toBeNull();
    expect(v.artifacts.change?.git?.commit).toBe(head);
    expect(v.status).toBe("succeeded");
  });

  it("never accepts a head pushed by a session whose lease had ended", async () => {
    const { c, alice, bob, runId } = await setupOne();
    const a = await claimed(alice, "c-1");
    const stale = "5a".repeat(20);
    // The lease ends; with the coordinator stopped, the session still takes a push for one TTL.
    c.clock.now += 61_000;
    expect(c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", stale)).toMatchObject({
      ok: true,
      value: { accepted: true },
    });
    await tick(c, 1);
    expect(c.git.session(a.access.git?.id ?? "")?.closed).toBe(true);
    const ref = a.request.pushRef ?? "";
    expect(await c.t.scheduler.workers.acceptedHead(runId, ref)).toBeUndefined();
    // The attempt runs again with no new push, claiming that head: refused.
    const b = await claimed(bob, "c-2");
    expect(await bob.service.report("bob-mbp", b.lease.fence, submitted(b, stale))).toMatchObject({
      ok: false,
      error: { code: "invalid_report" },
    });
  });

  it("serves a lease's push records only to the worker holding it", async () => {
    const { alice, bob } = await setupOne();
    const a = await claimed(alice, "c-1");
    expect((await alice.service.pushes("alice-mbp", a.lease.fence)).ok).toBe(true);
    // Bob's transport proves bob: alice's fence names another holder.
    expect(await bob.service.pushes("bob-mbp", a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
  });
});

describe("lease blobs", () => {
  it("serve only what the lease's request names, and only to the lease's holder", async () => {
    const { c, alice, bob } = await setupOne();
    const a = await claimed(alice, "c-1");
    // Held by the coordinator, but not named by this request.
    const held = await c.t.blobs.put("someone else's evidence", "text/plain");
    await expect(alice.remote(a.lease.fence).get(held)).rejects.toThrow(/403/);
    // Another worker can't upload or read under alice's lease.
    await expect(bob.remote(a.lease.fence).put("x", "text/plain")).rejects.toThrow(/403/);
    // Bytes that don't hash to their name are refused before anything is stored.
    const transport = alice.link.transport;
    const sent = await transport.request(
      { transport: "tailnet", host: "mini" },
      {
        method: "PUT",
        path: WORKER_ROUTES.blob.replace(":hash", held),
        headers: { "x-factory-lease": JSON.stringify(a.lease.fence) },
        body: new TextEncoder().encode("not those bytes"),
      },
    );
    expect(sent.ok && sent.value.status).toBe(400);
  });
});

describe("renewals", () => {
  it("move every grant later with the lease, within the hard cap", async () => {
    const { c, alice } = await setupOne();
    const a = await claimed(alice, "c-1");
    const session = a.access.git?.id ?? "";
    const before = c.git.session(session)?.expiresAt ?? 0;
    c.clock.now += 30_000;
    const renewed = await alice.service.renew("alice-mbp", a.lease.fence);
    expect(renewed.ok).toBe(true);
    if (!renewed.ok) return;
    expect(c.git.session(session)?.expiresAt).toBe(renewed.value.expiresAt + renewed.value.ttlMs);
    expect(c.git.session(session)?.expiresAt).toBeGreaterThan(before);
    expect(c.plane.grant(`dp:${a.lease.leaseId}`)?.expiresAt).toBe(renewed.value.expiresAt);
    // The broker's lease deadline moves too, in its own unit (epoch seconds).
    expect(c.broker.renewed.at(-1)).toEqual([
      a.request.runId,
      a.lease.leaseId,
      Math.floor(renewed.value.expiresAt / 1000),
    ]);
    expect(c.git.session(session)?.cap).toBeLessThanOrEqual(
      c.clock.now - 30_000 + (a.request.limits.maxMinutes ?? 360) * 60_000 + 600_000,
    );
  });

  it("stop an attempt whose run was canceled, and revoke its access", async () => {
    const { c, alice, runId } = await setupOne();
    const a = await claimed(alice, "c-1");
    expect(
      (await c.t.act(runId, { kind: "cancel" }, (await c.t.view(runId)).workItem.requester)).ok,
    ).toBe(true);
    expect(await alice.service.renew("alice-mbp", a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "canceled" },
    });
    expect(c.git.session(a.access.git?.id ?? "")?.closed).toBe(true);
    expect(c.plane.allows("stable-alice-mbp", a.access.git?.id ?? "")).toBe(false);
  });
});

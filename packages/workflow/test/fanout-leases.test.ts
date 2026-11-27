/**
 * Fanout branches on remote workers (P2-37): one sandbox, one git branch and one lease per branch,
 * each with its own access, through the dispatcher's `WorkerService` with the fake git proxy,
 * data plane, model tokens and broker, and the coordinator's clocks driven by the test.
 */
import { describe, expect, it } from "vitest";
import { compileFactory, type FactoryDocument, gitSessionIdOf } from "../src/index.ts";
import { coordinatorFor, ofType } from "./dispatch-harness.ts";
import { factoryYaml, loadAgent, runnerYaml } from "./fixture.ts";

const sha = (n: number) => n.toString(16).padStart(40, "0");

const flow: FactoryDocument = {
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

async function start(ttlMs = 6_000) {
  const compiled = await compileFactory([factoryYaml(), runnerYaml, flow], { loadAgent });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  const c = await coordinatorFor({ factory: compiled.value, workflow: "acme.fanout", ttlMs });
  const alice = c.worker("alice-mbp");
  const bob = c.worker("bob-mbp");
  await alice.hello();
  await bob.hello();
  const runId = await c.submit();
  await c.t.drain();
  return { c, alice, bob, runId };
}

describe("fanout branches on workers", () => {
  it("grants each branch its own lease, git session and push ref, and records both reports", async () => {
    const { c, alice, bob, runId } = await start();
    const a = await alice.assigned("a-1");
    const b = await bob.assigned("b-1");
    expect([a.request.stage, b.request.stage]).toEqual([
      { id: "generate", attempt: 1, branch: "b1" },
      { id: "generate", attempt: 1, branch: "b2" },
    ]);
    // A lease of its own under the branch's key, with its own epoch.
    expect(a.lease.fence).toMatchObject({
      stream: `run:${runId}/b1`,
      holder: "alice-mbp",
      epoch: 1,
    });
    expect(b.lease.fence).toMatchObject({ stream: `run:${runId}/b2`, holder: "bob-mbp", epoch: 1 });
    expect(a.lease.leaseId).toBe(`${runId}:generate.b1:1:g1e1`);
    expect(b.lease.leaseId).toBe(`${runId}:generate.b2:1:g1e1`);
    // Its own git session, pushing only its own branch.
    expect(a.request.pushRef).toBe(`refs/heads/factory/${runId}/b1`);
    expect(b.request.pushRef).toBe(`refs/heads/factory/${runId}/b2`);
    expect(a.access.git?.id).toBe(gitSessionIdOf(a.lease.leaseId));
    expect(b.access.git?.id).toBe(gitSessionIdOf(b.lease.leaseId));
    expect(c.git.opened.map((o) => o.pushRefs)).toEqual([
      [`refs/heads/factory/${runId}/b1`],
      [`refs/heads/factory/${runId}/b2`],
    ]);
    // A worker can't use another branch's lease.
    expect(await alice.renew(b.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
    // A push to the sibling's branch is refused by the session.
    expect(
      c.git.push(a.access.git?.id ?? "", `refs/heads/factory/${runId}/b2`, sha(9)),
    ).toMatchObject({ ok: true, value: { accepted: false, reason: "ref_not_allowed" } });
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    c.git.push(b.access.git?.id ?? "", b.request.pushRef ?? "", sha(2));
    const reportA = await alice.report(a.lease.fence, alice.change(a.request, sha(1)));
    expect(reportA).toEqual({ ok: true, value: { leaseId: a.lease.leaseId, duplicate: false } });
    // The same report again gets its first answer.
    expect(await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, duplicate: true },
    });
    // A different report under the same lease is refused.
    expect(await alice.report(a.lease.fence, alice.change(a.request, sha(3)))).toMatchObject({
      ok: false,
      error: { code: "invalid_report" },
    });
    const reportB = await bob.report(b.lease.fence, bob.change(b.request, sha(2)));
    expect(reportB.ok).toBe(true);
    await c.t.drain();
    const events = await c.t.events(runId);
    const completed = ofType(events, "fanout.branch_completed").map(
      (e) => e.payload as { branch: string; outcome: string },
    );
    expect(completed.map((x) => [x.branch, x.outcome])).toEqual([
      ["b1", "candidate"],
      ["b2", "candidate"],
    ]);
    const v = await c.t.view(runId);
    expect(v.status).toBe("succeeded");
    expect(v.artifacts.change?.git).toMatchObject({
      commit: sha(1),
      branch: `factory/${runId}/b1`,
    });
    // Both sessions were closed with their leases.
    expect(c.git.closes.sort()).toEqual([a.access.git?.id, b.access.git?.id].sort());
    const replay = await c.t.checkLog();
    expect(replay.matches).toBe(true);
  });

  it("reclaims only the branch whose worker went quiet; the run never stalls", async () => {
    const { c, alice, bob, runId } = await start();
    const a = await alice.assigned("a-1");
    const b = await bob.assigned("b-1");
    // Bob renews; Alice goes quiet past her lease.
    c.clock.now += 4_000;
    expect((await bob.renew(b.lease.fence)).ok).toBe(true);
    c.clock.now += 4_000;
    expect((await bob.renew(b.lease.fence)).ok).toBe(true);
    await c.sweep();
    let v = await c.t.view(runId);
    expect(v.status).toBe("running");
    expect(v.fanout?.branches.map((x) => x.phase)).toEqual(["ready", "leased"]);
    const expired = ofType(await c.t.events(runId), "lease.expired").map(
      (e) => (e.payload as { leaseId: string }).leaseId,
    );
    expect(expired).toEqual([a.lease.leaseId]);
    // Alice's session went with her lease; her late report is refused.
    expect(c.git.closes).toContain(a.access.git?.id);
    expect(await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    // The branch is offered again under a new lease of its own (the next epoch of its key).
    const again = await alice.assigned("a-2");
    expect(again.request.stage).toEqual({ id: "generate", attempt: 1, branch: "b1" });
    expect(again.lease.leaseId).toBe(`${runId}:generate.b1:1:g1e3`);
    c.git.push(again.access.git?.id ?? "", again.request.pushRef ?? "", sha(4));
    c.git.push(b.access.git?.id ?? "", b.request.pushRef ?? "", sha(5));
    expect((await alice.report(again.lease.fence, alice.change(again.request, sha(4)))).ok).toBe(
      true,
    );
    expect((await bob.report(b.lease.fence, bob.change(b.request, sha(5)))).ok).toBe(true);
    await c.t.drain();
    v = await c.t.view(runId);
    expect(v.status).toBe("succeeded");
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("closes every branch's lease when the run is canceled", async () => {
    const { c, alice, bob, runId } = await start();
    const a = await alice.assigned("a-1");
    const b = await bob.assigned("b-1");
    const r = await c.t.act(runId, { kind: "cancel" }, { kind: "user", id: "requester" });
    expect(r.ok).toBe(true);
    // Each worker learns it at its next renewal; each lease's session goes.
    expect(await alice.renew(a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "canceled" },
    });
    expect(await bob.renew(b.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "canceled" },
    });
    expect(c.git.closes.sort()).toEqual([a.access.git?.id, b.access.git?.id].sort());
    expect((await c.t.view(runId)).status).toBe("canceled");
    expect((await c.t.checkLog()).matches).toBe(true);
  });
});

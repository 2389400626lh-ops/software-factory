/**
 * The review's races, run as races (P2-R1a H1, H5): calls in flight together over the JSON
 * loopback, never one after the other.
 *
 * - H1: a worker that names another worker's lease (its stream, generation and epoch, with its
 *   own name as holder) while that worker renews and reports: the other lease, its receipt and
 *   its grants are untouched.
 * - H5: one worker's retried claim racing its original gets the same assignment; two workers
 *   racing for a pool capped at one get one assignment between them.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import { type AgentStageOutcome, type AttemptAssignment, gitChangeHash } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import {
  type Coordinator,
  coordinatorFor,
  factoryWith,
  shaFor,
  type Worker,
  workerFor,
} from "./worker-harness.ts";

const ofType = (events: FactoryEvent[], type: string) => events.filter((e) => e.type === type);

async function claimed(w: Worker, id: string): Promise<AttemptAssignment> {
  const r = await w.claim(id);
  if (!r.ok || !r.value) throw new Error(`no assignment: ${JSON.stringify(r)}`);
  return r.value;
}

function submitted(a: AttemptAssignment, head: string) {
  const git = {
    repo: a.request.repo.slug,
    ref: a.request.pushRef ?? "",
    baseRef: a.request.repo.baseRef,
    baseSha: a.request.repo.baseSha,
    headSha: head,
  };
  const outcome: AgentStageOutcome = {
    kind: "submitted",
    artifacts: [{ name: "change", type: "git/change", hash: gitChangeHash(git), git }],
    usage: { costUsd: 0.25 },
  };
  return { outcome };
}

/** What a lease holds: its record, its receipt, and whether its grants still work. */
async function held(c: Coordinator, a: AttemptAssignment) {
  const session = a.access.git?.id ?? "";
  return {
    closed: (await c.t.scheduler.workers.lease(a.lease.leaseId))?.closed,
    receipt: await c.t.engine.core.receipt(`outcome:${a.lease.leaseId}`),
    frozen: c.git.session(session)?.frozen,
    git: c.git.works(session),
    plane: c.plane.allows("stable-alice-mbp", session),
    model: c.models.valid(c.models.nth(1)),
  };
}

describe("a worker naming another worker's lease (H1)", () => {
  it("leaves the lease, its receipt and its grants untouched while its holder renews", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    const bob = workerFor(c, "bob-mbp");
    await alice.hello();
    await bob.hello();
    await c.submit();
    const a = await claimed(alice, "c-1");
    const head = shaFor(a.request);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", head);
    // Bob's transport proves bob; the fence names alice's lease with bob as its holder.
    const forged: Fence = { ...a.lease.fence, holder: "bob-mbp" };
    c.clock.now += 20_000;
    const [report, renew, pushes, release, upload, own] = await Promise.all([
      bob.service.report("bob-mbp", forged, submitted(a, head)),
      bob.service.renew("bob-mbp", forged),
      bob.service.pushes("bob-mbp", forged),
      bob.service.release("bob-mbp", forged, "shutdown"),
      bob
        .remote(forged)
        .put("bob's bytes", "text/plain")
        .then(
          () => "stored",
          () => "refused",
        ),
      alice.service.renew("alice-mbp", a.lease.fence),
    ]);
    for (const refused of [report, renew, pushes, release]) expect(refused.ok).toBe(false);
    expect(upload).toBe("refused");
    expect(own.ok).toBe(true);
    expect(await held(c, a)).toEqual({
      closed: undefined,
      receipt: undefined,
      frozen: false,
      git: true,
      plane: true,
      model: true,
    });
    // Alice's own report is the one recorded.
    expect(await alice.service.report("alice-mbp", a.lease.fence, submitted(a, head))).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, duplicate: false },
    });
    expect((await c.t.engine.core.receipt(`outcome:${a.lease.leaseId}`))?.worker).toBe("alice-mbp");
  });

  it("can't settle the attempt by racing its holder's report", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    const bob = workerFor(c, "bob-mbp");
    await alice.hello();
    await bob.hello();
    const runId = await c.submit();
    const a = await claimed(alice, "c-1");
    const head = shaFor(a.request);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", head);
    const forged: Fence = { ...a.lease.fence, holder: "bob-mbp" };
    // Bob's report goes first, alice's while it is in flight.
    const bobs = bob.service.report("bob-mbp", forged, {
      outcome: { kind: "no_op", reason: "Nothing to do.", usage: { costUsd: 0 } },
    });
    const alices = alice.service.report("alice-mbp", a.lease.fence, submitted(a, head));
    const [b, x] = await Promise.all([bobs, alices]);
    expect(b.ok).toBe(false);
    expect(x).toEqual({ ok: true, value: { leaseId: a.lease.leaseId, duplicate: false } });
    expect((await c.t.view(runId)).artifacts.change?.git?.commit).toBe(head);
    expect(ofType(await c.t.events(runId), "stage.completed")).toHaveLength(1);
  });
});

describe("claims in flight together (H5)", () => {
  it("answer one worker's retried claim id with the assignment its original got", async () => {
    const c = await coordinatorFor();
    const alice = workerFor(c, "alice-mbp");
    await alice.hello();
    // Two attempts are ready, so a second grant would find one.
    const first = await c.submit();
    const second = await c.submit();
    const [x, y] = await Promise.all([alice.claim("c-1"), alice.claim("c-1")]);
    if (!x.ok || !x.value || !y.ok || !y.value)
      throw new Error(`no assignments: ${JSON.stringify([x, y])}`);
    expect(y.value.lease.leaseId).toBe(x.value.lease.leaseId);
    const granted = [
      ...ofType(await c.t.events(first), "lease.granted"),
      ...ofType(await c.t.events(second), "lease.granted"),
    ];
    expect(granted).toHaveLength(1);
  });

  it("give a pool capped at one to one of two workers claiming at once", async () => {
    const factory = await factoryWith({
      local: { providers: [{ type: "docker", isolation: "container" }], max_concurrent_runs: 1 },
    });
    const c = await coordinatorFor({ factory });
    const alice = workerFor(c, "alice-mbp");
    const bob = workerFor(c, "bob-mbp");
    await alice.hello();
    await bob.hello();
    const runs = [await c.submit(), await c.submit()];
    const answers = await Promise.all([alice.claim("c-a"), bob.claim("c-b")]);
    const assigned = answers.filter((r) => r.ok && r.value !== null);
    expect(assigned).toHaveLength(1);
    let granted = 0;
    for (const runId of runs) granted += ofType(await c.t.events(runId), "lease.granted").length;
    expect(granted).toBe(1);
    // While that lease holds the pool's slot, the other run waits.
    const holder = answers.findIndex((r) => r.ok && r.value !== null);
    const other = holder === 0 ? bob : alice;
    expect(await other.claim("c-again")).toEqual({ ok: true, value: null });
  });
});

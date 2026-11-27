/**
 * P2-R3d's dispatcher findings (Wave 3c, P2-F58), through the dispatcher's `WorkerService` with
 * the fake git proxy, data plane, model tokens and broker, and the coordinator's clocks driven by
 * the test (dispatch-harness.ts):
 *
 * - H3: a branch's report and a blackboard note are admitted in the transaction that commits
 *   them, against the branch lease's exact fence, its current durable expiry and the run's active
 *   branch. One that no longer holds its lease gets no success receipt and no accepted head; a
 *   valid renewal made meanwhile counts; an identical retry of what was accepted gets its first
 *   answer.
 * - M6: an attempt whose profile names MCP servers goes only where it can run with MCP: a pool
 *   that offers Docker (the egress gateway's sandboxes), a worker that offers Docker too.
 * - L1: a branch's request carries the blackboard's newest page, and the cursor of older notes.
 * - R3e N1 (the dispatcher's half): a run held for a worker (`heldFor`) is claimed only by that
 *   worker's `claimRun`.
 * - R3f M1 (Wave 3d, P2-F67): the sweep that closes a canceled branch's live lease keeps its push
 *   as the lease's evidence and makes it no accepted head, through a restart too; a hand-back's
 *   close still makes its push the branch's head, which a resumed lease is checked against.
 * - R3h M1 (P2-F72): so does a canceled branch's worker handing its lease back at shutdown before
 *   the sweep: the release's receipt commits no `lease.released`, so it is no hand-back.
 * - R3f M2: a cold coordinator that can't load the run's pinned config refuses a branch's report
 *   as retryable, with no receipt and no head; once the config loads, the retry is recorded once.
 */
import type { FactoryEvent, NodeId } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  BLACKBOARD_PAGE,
  type ChangeStats,
  type CompiledFactory,
  canonical,
  compileFactory,
  type FactoryDocument,
  type GitChange,
  sha256Hex,
  type WorkClaim,
} from "../../src/index.ts";
import {
  type Coordinator,
  coordinatorFor,
  HELLO,
  ofType,
  type Worker,
} from "../dispatch-harness.ts";

/** Waits (on real time, briefly) until `done` holds. */
async function until(done: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 2_000; i++) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error("timed out waiting");
}

import { factoryYaml, loadAgent, runnerYaml, setup } from "../fixture.ts";

const sha = (n: number) => n.toString(16).padStart(40, "0");
const TTL = 6_000;

const agentStage = {
  kind: "agent",
  agent: "implementer",
  permissions: "workspace_write",
  outputs: ["change"],
};

const workflow = (name: string, stages: unknown[]): FactoryDocument => ({
  file: `.factory/workflows/${name}.yaml`,
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name, version: 1 },
    spec: { artifacts: { change: { type: "git/change" } }, stages },
  },
});

const fanout = workflow("acme.fanout", [
  {
    id: "generate",
    kind: "fanout",
    width: 2,
    share: "blackboard",
    stage: agentStage,
    select: { strategy: "best_by", by: "-diff.lines" },
  },
]);

async function factory(docs: FactoryDocument[] = [], pools?: unknown): Promise<CompiledFactory> {
  const r = await compileFactory(
    [
      factoryYaml({
        pools: pools ?? {
          local: {
            providers: [{ type: "docker", isolation: "container" }],
            max_concurrent_runs: 4,
          },
        },
      }),
      runnerYaml,
      fanout,
      ...docs,
    ],
    { loadAgent },
  );
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

async function start(workflowName = "acme.fanout", f?: CompiledFactory) {
  const c = await coordinatorFor({
    factory: f ?? (await factory()),
    workflow: workflowName,
    ttlMs: TTL,
  });
  const alice = c.worker("alice-mbp");
  const bob = c.worker("bob-mbp");
  await alice.hello();
  await bob.hello();
  return { c, alice, bob };
}

let runs = 0;
async function submit(c: Coordinator, workflowName: string) {
  runs += 1;
  const runId = await c.t.submit({
    workflow: workflowName,
    dedupeKey: `acme/app#${900 + runs}`,
    source: { type: "github.issue", externalId: `#${900 + runs}`, deliveryId: `r3d-${runs}` },
  });
  await c.t.drain();
  return runId;
}

const STATS: ChangeStats = { paths: ["src/a.ts"], linesChanged: 3, filesChanged: 1 };

/**
 * The change statistics read for `branch`'s change: unknown until its `at`-th read, when `then`
 * runs first. A decision's preparation (`prepare`) reads every branch's change whose statistics
 * aren't cached yet, so `then` runs while a sibling's command is being prepared, before the
 * transaction that records it.
 */
function onRead(c: Coordinator, branch: string, at: number, then: () => unknown) {
  let reads = 0;
  c.t.engine.options.describeChange = async (git: GitChange) => {
    if (!git.ref.endsWith(`/${branch}`)) return STATS;
    reads += 1;
    if (reads < at) return undefined;
    if (reads === at) await then();
    return STATS;
  };
}

const branchEvents = (all: FactoryEvent[], type: string, branch: string) =>
  all.filter(
    (e) =>
      e.type === type &&
      ((e.payload as { stage?: { branch?: string } }).stage?.branch === branch ||
        (e.payload as { branch?: string }).branch === branch),
  );

/** The command key a note's write is recorded under (dispatch.ts, `blackboard.append`). */
const noteKey = (leaseId: string, text: string, previous?: string) =>
  `note:${leaseId}:${sha256Hex(canonical([text, previous ?? null]))}`;

const cancel = (c: Coordinator, runId: string) =>
  c.t.act(runId, { kind: "cancel" }, { kind: "user", id: "requester" });

/** b2 reported first, so its change is the one b1's report reads again while it is prepared. */
async function twoBranches() {
  const { c, alice, bob } = await start();
  const runId = await submit(c, "acme.fanout");
  const a = await alice.assigned("a-1");
  const b = await bob.assigned("b-1");
  return { c, alice, bob, runId, a, b };
}

describe("R3d H3: a branch's report is admitted against its lease in the transaction that records it", () => {
  it("refuses a report whose run was canceled while it was prepared: no receipt, no head", async () => {
    const { c, alice, bob, runId, a, b } = await twoBranches();
    onRead(c, "b2", 2, async () => {
      expect((await cancel(c, runId)).ok).toBe(true);
    });
    c.git.push(b.access.git?.id ?? "", b.request.pushRef ?? "", sha(2));
    expect((await bob.report(b.lease.fence, bob.change(b.request, sha(2)))).ok).toBe(true);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    // b1's lease is live throughout: only the run moved on, while the report was prepared.
    const report = await alice.report(a.lease.fence, alice.change(a.request, sha(1)));
    expect(report).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    expect(await c.t.engine.core.receipt(`outcome:${a.lease.leaseId}`)).toBeUndefined();
    expect(await c.dispatcher.acceptedHead(runId, a.request.pushRef ?? "")).toBeUndefined();
    const all = await c.t.events(runId);
    expect(branchEvents(all, "stage.submitted", "b1")).toHaveLength(0);
    // A retry is refused the same way: nothing says the report was accepted.
    expect(await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    // The ordinary sweep closes b1's lease, still live, as canceled (R3f M1): its push is kept
    // as the lease's evidence (the frozen, complete snapshot of its own session), and becomes no
    // head; the session goes.
    const ref = a.request.pushRef ?? "";
    const session = a.access.git?.id ?? "";
    await c.sweep();
    const swept = await c.dispatcher.lease(a.lease.leaseId);
    expect(swept?.closed?.why).toBe("canceled");
    expect(swept?.closing).toBeUndefined();
    expect(swept?.snapshot).toMatchObject({ sessionId: session, frozen: true, complete: true });
    expect(swept?.snapshot?.pushes.filter((p) => p.accepted)).toMatchObject([
      { ref, newSha: sha(1) },
    ]);
    expect(await c.dispatcher.acceptedHead(runId, ref)).toBeUndefined();
    expect(c.git.session(session)?.closed).toBe(true);
    expect(await c.t.engine.core.receipt(`outcome:${a.lease.leaseId}`)).toBeUndefined();
    // A new process on the same store sweeps before it serves: still no head, no receipt.
    await c.restart();
    expect(await c.dispatcher.acceptedHead(runId, ref)).toBeUndefined();
    expect(await c.t.engine.core.receipt(`outcome:${a.lease.leaseId}`)).toBeUndefined();
    expect((await c.dispatcher.lease(a.lease.leaseId))?.snapshot?.sessionId).toBe(session);
    expect((await c.t.view(runId)).status).toBe("canceled");
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("makes no head of a canceled branch's push when its worker hands the lease back at shutdown, before the sweep and after a restart (R3h M1)", async () => {
    const { c, alice, bob, runId, a, b } = await twoBranches();
    onRead(c, "b2", 2, async () => {
      expect((await cancel(c, runId)).ok).toBe(true);
    });
    c.git.push(b.access.git?.id ?? "", b.request.pushRef ?? "", sha(2));
    expect((await bob.report(b.lease.fence, bob.change(b.request, sha(2)))).ok).toBe(true);
    const ref = a.request.pushRef ?? "";
    const session = a.access.git?.id ?? "";
    c.git.push(session, ref, sha(1));
    expect(await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    // b1's worker shuts down while its lease is still live, before any sweep. The log takes the
    // hand-back (its receipt), but the cancel had released the branch already: the hand-back
    // commits no `lease.released` of its own, so the branch was never handed back, and its push is
    // only the lease's evidence.
    expect(await alice.release(a.lease.fence)).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId },
    });
    expect((await c.t.engine.core.receipt(`release:${a.lease.leaseId}`))?.events).toEqual([]);
    expect(
      (await c.t.events(runId))
        .filter(
          (e) =>
            e.type === "lease.released" &&
            (e.payload as { leaseId?: string }).leaseId === a.lease.leaseId,
        )
        .map((e) => (e.payload as { reason?: string }).reason),
    ).toEqual(["canceled"]);
    const handed = await c.dispatcher.lease(a.lease.leaseId);
    expect(handed?.closed?.why).toBe("released");
    expect(handed?.snapshot?.pushes.filter((p) => p.accepted)).toMatchObject([
      { ref, newSha: sha(1) },
    ]);
    expect(await c.dispatcher.acceptedHead(runId, ref)).toBeUndefined();
    // Neither the sweep nor a new process on the same store makes it a head.
    await c.sweep();
    expect(await c.dispatcher.acceptedHead(runId, ref)).toBeUndefined();
    expect((await c.dispatcher.lease(a.lease.leaseId))?.closing).toBeUndefined();
    expect(c.git.session(session)?.closed).toBe(true);
    await c.restart();
    expect(await c.dispatcher.acceptedHead(runId, ref)).toBeUndefined();
    expect(await c.t.engine.core.receipt(`outcome:${a.lease.leaseId}`)).toBeUndefined();
    expect((await c.dispatcher.lease(a.lease.leaseId))?.snapshot?.sessionId).toBe(session);
    expect((await c.t.view(runId)).status).toBe("canceled");
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("still makes a branch's hand-back its head when a restart cut the close short, and resumes a lease on it", async () => {
    const { c, alice, runId, a } = await twoBranches();
    const ref = a.request.pushRef ?? "";
    const session = a.access.git?.id ?? "";
    c.git.push(session, ref, sha(1));
    // The coordinator stops just after the log took b1's hand-back, before its close began.
    let stopped = false;
    c.hooked.afterWrite(
      (bucket, key) => bucket === "receipt" && key === `release:${a.lease.leaseId}`,
      async () => {
        stopped = true;
        await new Promise(() => {});
      },
    );
    void alice.release(a.lease.fence);
    await until(() => stopped);
    expect((await c.dispatcher.lease(a.lease.leaseId))?.closed).toBeUndefined();
    // The new process's sweep finds the lease live and no longer the branch's: it closes it, and
    // the hand-back's push, taken under the live fence, is the branch's accepted head.
    await c.restart();
    expect(await c.dispatcher.acceptedHead(runId, ref)).toMatchObject({
      sha: sha(1),
      leaseId: a.lease.leaseId,
      sessionId: session,
      push: { ref, newSha: sha(1), accepted: true },
    });
    expect((await c.dispatcher.lease(a.lease.leaseId))?.closing).toBeUndefined();
    expect(c.git.session(session)?.closed).toBe(true);
    // b1 is offered again; a lease whose session pushes nothing reports that head, and it counts.
    const carol = c.worker("carol-mbp");
    await carol.hello();
    const again = await carol.assigned("c-1");
    expect(again.request.pushRef).toBe(ref);
    expect(again.lease.fence.stream).toBe(a.lease.fence.stream);
    expect(await carol.report(again.lease.fence, carol.change(again.request, sha(1)))).toEqual({
      ok: true,
      value: { leaseId: again.lease.leaseId, duplicate: false },
    });
    expect(branchEvents(await c.t.events(runId), "stage.submitted", "b1")).toHaveLength(1);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("refuses a report whose branch was handed to another worker while it was prepared", async () => {
    const { c, alice, bob, runId, a, b } = await twoBranches();
    const carol = c.worker("carol-mbp");
    await carol.hello();
    let reassigned: Awaited<ReturnType<Worker["assigned"]>> | undefined;
    onRead(c, "b2", 2, async () => {
      // b1's lease runs out, the sweep reclaims it, and Carol is given the branch again.
      c.clock.now += TTL + 1_000;
      await c.sweep();
      reassigned = await carol.assigned("c-1");
    });
    c.git.push(b.access.git?.id ?? "", b.request.pushRef ?? "", sha(2));
    expect((await bob.report(b.lease.fence, bob.change(b.request, sha(2)))).ok).toBe(true);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    const report = await alice.report(a.lease.fence, alice.change(a.request, sha(1)));
    expect(report).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    expect(reassigned?.lease.fence.stream).toBe(a.lease.fence.stream);
    expect(reassigned?.lease.fence.epoch).toBeGreaterThan(a.lease.fence.epoch);
    expect(await c.t.engine.core.receipt(`outcome:${a.lease.leaseId}`)).toBeUndefined();
    const all = await c.t.events(runId);
    expect(branchEvents(all, "stage.submitted", "b1")).toHaveLength(0);
    // Carol's lease is the branch's, and her report is the one recorded.
    if (!reassigned) throw new Error("no reassignment");
    c.git.push(reassigned.access.git?.id ?? "", reassigned.request.pushRef ?? "", sha(3));
    expect(
      (await carol.report(reassigned.lease.fence, carol.change(reassigned.request, sha(3)))).ok,
    ).toBe(true);
    expect((await c.dispatcher.acceptedHead(runId, a.request.pushRef ?? ""))?.sha).toBe(sha(3));
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("admits a report whose lease its worker renewed while it was prepared, past the report's own renewal", async () => {
    const { c, alice, bob, runId, a, b } = await twoBranches();
    onRead(c, "b2", 2, async () => {
      // The report's hold renewed the lease once, when it started; its timers don't fire. The
      // worker's own heartbeat renews it, then the clock passes the hold's renewal.
      c.clock.now += TTL - 1_000;
      expect((await alice.renew(a.lease.fence)).ok).toBe(true);
      c.clock.now += 2_000;
    });
    c.git.push(b.access.git?.id ?? "", b.request.pushRef ?? "", sha(2));
    expect((await bob.report(b.lease.fence, bob.change(b.request, sha(2)))).ok).toBe(true);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    const report = await alice.report(a.lease.fence, alice.change(a.request, sha(1)));
    expect(report).toEqual({ ok: true, value: { leaseId: a.lease.leaseId, duplicate: false } });
    const all = await c.t.events(runId);
    expect(branchEvents(all, "stage.submitted", "b1")).toHaveLength(1);
    expect((await c.dispatcher.acceptedHead(runId, a.request.pushRef ?? ""))?.sha).toBe(sha(1));
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("answers an identical retry of an accepted report with its first answer, after the lease ended and the run moved on", async () => {
    const { c, alice, runId, a } = await twoBranches();
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    const outcome = alice.change(a.request, sha(1));
    expect((await alice.report(a.lease.fence, outcome)).ok).toBe(true);
    const receipt = await c.t.engine.core.receipt(`outcome:${a.lease.leaseId}`);
    // The receipt names the worker that holds the branch's lease.
    expect(receipt?.worker).toBe("alice-mbp");
    expect(receipt?.events.length).toBeGreaterThan(0);
    expect((await cancel(c, runId)).ok).toBe(true);
    c.clock.now += TTL * 3;
    expect(await alice.report(a.lease.fence, outcome)).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, duplicate: true },
    });
    // Other bytes under the same lease are refused, and someone else's worker gets nothing.
    expect(await alice.report(a.lease.fence, alice.change(a.request, sha(9)))).toMatchObject({
      ok: false,
      error: { code: "invalid_report" },
    });
    expect(await c.worker("bob-mbp").report(a.lease.fence, outcome)).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
  });
});

describe("R3d H3: a blackboard note is admitted the same way", () => {
  it("refuses a note whose run was canceled while it was prepared, with no receipt", async () => {
    const { c, bob, runId, a, b } = await twoBranches();
    // The note's preview reads b2's change once (read 2), its command's preparation again (3).
    onRead(c, "b2", 3, async () => {
      expect((await cancel(c, runId)).ok).toBe(true);
    });
    c.git.push(b.access.git?.id ?? "", b.request.pushRef ?? "", sha(2));
    expect((await bob.report(b.lease.fence, bob.change(b.request, sha(2)))).ok).toBe(true);
    const text = "The tokenizer is the hot path.";
    const note = await c.dispatcher.blackboard.append("alice-mbp", a.lease.fence, { text });
    expect(note).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    expect(await c.t.engine.core.receipt(noteKey(a.lease.leaseId, text))).toBeUndefined();
    expect(ofType(await c.t.events(runId), "blackboard.note_appended")).toHaveLength(0);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("refuses a note under a lease the coordinator handed back while it was prepared", async () => {
    const { c, bob, a, b, runId } = await twoBranches();
    onRead(c, "b2", 3, async () => {
      // Core's lease row ends (as a release or a close ends it); the run's row still names it.
      expect((await c.t.engine.core.leases.release(a.lease.fence)).ok).toBe(true);
    });
    c.git.push(b.access.git?.id ?? "", b.request.pushRef ?? "", sha(2));
    expect((await bob.report(b.lease.fence, bob.change(b.request, sha(2)))).ok).toBe(true);
    const text = "Seen: the cache misses on cold start.";
    const note = await c.dispatcher.blackboard.append("alice-mbp", a.lease.fence, { text });
    expect(note).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    expect(await c.t.engine.core.receipt(noteKey(a.lease.leaseId, text))).toBeUndefined();
    expect(ofType(await c.t.events(runId), "blackboard.note_appended")).toHaveLength(0);
  });

  it("records a note whose lease was renewed while it was prepared, and answers its retry the same", async () => {
    const { c, alice, bob, a, b, runId } = await twoBranches();
    onRead(c, "b2", 3, async () => {
      c.clock.now += TTL - 1_000;
      expect((await alice.renew(a.lease.fence)).ok).toBe(true);
      c.clock.now += 2_000;
    });
    c.git.push(b.access.git?.id ?? "", b.request.pushRef ?? "", sha(2));
    expect((await bob.report(b.lease.fence, bob.change(b.request, sha(2)))).ok).toBe(true);
    const text = "Profile: 61% in quote scanning.";
    const first = await c.dispatcher.blackboard.append("alice-mbp", a.lease.fence, { text });
    expect(first.ok).toBe(true);
    expect((await c.t.engine.core.receipt(noteKey(a.lease.leaseId, text)))?.worker).toBe(
      "alice-mbp",
    );
    c.clock.now += TTL * 3;
    expect(await c.dispatcher.blackboard.append("alice-mbp", a.lease.fence, { text })).toEqual(
      first,
    );
    expect(ofType(await c.t.events(runId), "blackboard.note_appended")).toHaveLength(1);
  });
});

// ─── M6 ──────────────────────────────────────────────────────────────────────────────────────

const tracker: FactoryDocument = {
  file: ".factory/profiles/tracker.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "TaskProfile",
    metadata: { name: "tracker" },
    spec: {
      mcp: [{ server: "tracker", tools: ["list_issues"] }],
      context: { budget_tokens: 4000 },
    },
  },
};
const withMcp = workflow("acme.mcp", [{ id: "implement", ...agentStage, profile: "tracker" }]);
const plain = workflow("acme.plain", [{ id: "implement", ...agentStage }]);
const mcpFanout = workflow("acme.mcp-fanout", [
  {
    id: "generate",
    kind: "fanout",
    width: 2,
    stage: { ...agentStage, profile: "tracker" },
    select: { strategy: "best_by", by: "-diff.lines" },
  },
]);

const SSH = { type: "ssh", isolation: "vm" };
const DOCKER = { type: "docker", isolation: "container" };
/** The harness's workers serve the pool `local`: here, with the providers given. */
const poolOf = (...providers: unknown[]) => ({ local: { providers, max_concurrent_runs: 4 } });

const take = (c: Coordinator, w: Worker, claimId: string) => {
  const body: WorkClaim = { claimId, free: 1, waitMs: 0 };
  return c.dispatcher.claim(w.node, body, new AbortController().signal);
};

/** A worker on a machine that offers `providers`, saying `mcp` when its Docker front started. */
async function machine(c: Coordinator, node: NodeId, providers: string[], mcp: boolean) {
  const w = c.worker(node);
  await w.hello();
  const said = await c.dispatcher.hello(w.node, { ...HELLO, providers, mcp });
  expect(said.ok).toBe(true);
  return w;
}

describe("R3d M6: an MCP attempt runs only where it can run with MCP", () => {
  it("blocks an MCP attempt in an SSH-only pool, never giving it to a Docker-and-SSH worker, and gives that worker a plain SSH attempt", async () => {
    const f = await factory([tracker, withMcp, plain], poolOf(SSH));
    const { c } = await start("acme.mcp", f);
    // Its Docker front started, so it says `mcp`; the pool only takes its SSH sandboxes.
    const mixed = await machine(c, "mixed-mbp", ["docker", "ssh"], true);
    const mcpRun = await submit(c, "acme.mcp");
    expect(await take(c, mixed, "m-1")).toEqual({ ok: true, value: null });
    expect(ofType(await c.t.events(mcpRun), "lease.granted")).toHaveLength(0);
    // The run says why at once, and names the pool: no worker anywhere can run it there.
    const v = await c.t.view(mcpRun);
    expect(v.current).toMatchObject({
      kind: "blocked",
      reason: "policy_denied",
      stage: { id: "implement" },
    });
    const blocked = ofType(await c.t.events(mcpRun), "run.status_changed").at(-1)?.payload as {
      blocked?: { pool?: string };
      detail?: string;
    };
    expect(blocked.blocked?.pool).toBe("local");
    expect(blocked.detail).toContain("Docker");
    expect(blocked.detail).toContain("local");
    // A plain attempt in the same pool goes to the same worker, over SSH.
    const plainRun = await submit(c, "acme.plain");
    const a = await take(c, mixed, "m-2");
    expect(a.ok && a.value?.request.runId).toBe(plainRun);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("blocks an MCP fanout in an SSH-only pool before any branch starts", async () => {
    const f = await factory([tracker, mcpFanout], poolOf(SSH));
    const { c } = await start("acme.mcp-fanout", f);
    const runId = await submit(c, "acme.mcp-fanout");
    const v = await c.t.view(runId);
    expect(v.current).toMatchObject({ kind: "blocked", reason: "policy_denied" });
    expect(ofType(await c.t.events(runId), "fanout.started")).toHaveLength(0);
  });

  it("gives an MCP attempt in a Docker-and-SSH pool only to a worker that offers Docker", async () => {
    const f = await factory([tracker, withMcp, plain], poolOf(SSH, DOCKER));
    const { c } = await start("acme.mcp", f);
    // An SSH-only machine that says `mcp` would still run the attempt over SSH: never given it.
    const sshOnly = await machine(c, "ssh-mbp", ["ssh"], true);
    const mixed = await machine(c, "mixed-mbp", ["docker", "ssh"], true);
    const runId = await submit(c, "acme.mcp");
    expect(await take(c, sshOnly, "s-1")).toEqual({ ok: true, value: null });
    const a = await take(c, mixed, "m-1");
    expect(a.ok && a.value?.request.runId).toBe(runId);
    // A plain attempt still goes to the SSH-only machine.
    const plainRun = await submit(c, "acme.plain");
    const b = await take(c, sshOnly, "s-2");
    expect(b.ok && b.value?.request.runId).toBe(plainRun);
  });
});

// ─── L1 ──────────────────────────────────────────────────────────────────────────────────────

describe("R3d L1: a branch starts with the blackboard's newest page, and the cursor of older notes", () => {
  it("gives a late branch a bounded board: the newest page, how many came before, and where they end", async () => {
    const { c, alice, bob } = await start();
    await submit(c, "acme.fanout");
    const a = await alice.assigned("a-1");
    const total = BLACKBOARD_PAGE * 2 + 20;
    const digests: string[] = [];
    for (let i = 1; i <= total; i++) {
      const previous = digests.at(-1);
      const r = await c.dispatcher.blackboard.append("alice-mbp", a.lease.fence, {
        text: `Note ${i}.`,
        ...(previous === undefined ? {} : { previousDigest: previous }),
      });
      if (!r.ok) throw new Error(JSON.stringify(r));
      digests.push(r.value.digest);
    }
    // b2 is claimed late, against the large board.
    const b = await bob.assigned("b-1");
    const input = b.request.inputs.find((i) => i.name === "fanout_blackboard");
    expect(input?.type).toBe("fanout/blackboard");
    const blob = await c.t.blobs.get(input?.hash ?? "");
    const text = new TextDecoder().decode(blob?.content);
    const listed = text.split("\n").filter((l) => l.startsWith("- n_"));
    // The newest page only, in order, ending with the board's latest note.
    expect(listed).toHaveLength(BLACKBOARD_PAGE);
    expect(listed[0]).toContain(`Note ${total - BLACKBOARD_PAGE + 1}.`);
    expect(listed.at(-1)).toContain(`Note ${total}.`);
    expect(text).not.toContain("Note 1.");
    // The board's revision (what a note is written over), how many older notes there are, and
    // the cursor they end at: `after` it, a read gives the notes listed.
    const olderEnd = digests[total - BLACKBOARD_PAGE - 1] ?? "";
    expect(text).toContain(`Revision: ${digests.at(-1)}`);
    expect(text).toContain(`${total - BLACKBOARD_PAGE} older notes`);
    expect(text).toContain(olderEnd);
    const after = await c.dispatcher.blackboard.read("bob-mbp", b.lease.fence, { after: olderEnd });
    expect(after.ok && after.value.notes.map((n) => n.text)[0]).toBe(
      `Note ${total - BLACKBOARD_PAGE + 1}.`,
    );
    expect(new TextEncoder().encode(text).byteLength).toBeLessThan(BLACKBOARD_PAGE * 200);
  });
});

// ─── R3e N1 ──────────────────────────────────────────────────────────────────────────────────

/** A Factory MCP session's worker, admitted and greeted as packages/factory-mcp's `work.claim`. */
async function sessionWorker(dispatcher: Coordinator["dispatcher"], node: NodeId) {
  const grant = { key: node, pools: "*" as const, tags: [], trusted: false, relay: false };
  dispatcher.admit(node, grant, { proof: node, ask: async () => grant });
  const welcome = await dispatcher.hello(node, {
    protocol: 1,
    version: "factory-mcp",
    pools: ["*"],
    providers: ["docker", "ssh"],
    harnesses: ["*"],
    capacity: { agents: 1 },
  });
  expect(welcome.ok).toBe(true);
  const body = (claimId: string): WorkClaim => ({ claimId, free: 1, waitMs: 0 });
  const signal = () => new AbortController().signal;
  return {
    claimRun: (runId: string, claimId: string) =>
      dispatcher.claimRun(runId, node, body(claimId), signal()),
    claim: (claimId: string) => dispatcher.claim(node, body(claimId), signal()),
  };
}

const SESSION = "mcp-00000000-0000-4000-8000-000000000001";

describe("R3e N1: a run held for a worker is claimed only by that worker's claimRun", () => {
  it("passes a held run over with the local worker on, and gives it to the held worker's claimRun", async () => {
    const held = new Map<string, NodeId>();
    const t = await setup({
      factory: await factory([plain]),
      specsFrom: "acme.plain",
      scheduler: { heldFor: (runId) => held.get(runId) },
    });
    const runId = await t.submit({ workflow: "acme.plain" });
    held.set(runId, SESSION);
    await t.drain();
    // The in-process worker passed it over: the attempt waits, with no lease.
    expect(t.executor.requests).toHaveLength(0);
    expect(ofType(await t.events(runId), "lease.granted")).toHaveLength(0);
    expect((await t.view(runId)).current).toMatchObject({ kind: "agent", phase: "ready" });
    const session = await sessionWorker(t.scheduler.workers, SESSION);
    // Not even the held worker gets it from an unrestricted claim.
    expect(await session.claim("c-1")).toEqual({ ok: true, value: null });
    const a = await session.claimRun(runId, "c-2");
    expect(a.ok && a.value?.request.runId).toBe(runId);
    expect(a.ok && a.value?.lease.fence.holder).toBe(SESSION);
    const granted = ofType(await t.events(runId), "lease.granted").map(
      (e) => (e.payload as { worker: string }).worker,
    );
    expect(granted).toEqual([SESSION]);
    // A run held for nobody is the in-process worker's, as before.
    const free = await t.submit({ workflow: "acme.plain", dedupeKey: "acme/app#free" });
    await t.drain();
    expect(t.executor.requests.map((r) => r.runId)).toEqual([free]);
    expect((await t.view(free)).status).toBe("succeeded");
  });

  it("passes a held run over for a team worker whose pools match, and frees it when the hold ends", async () => {
    const held = new Map<string, NodeId>();
    const c = await coordinatorFor({
      factory: await factory([plain]),
      workflow: "acme.plain",
      ttlMs: TTL,
      heldFor: (runId) => held.get(runId),
    });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    held.set(runId, SESSION);
    await c.t.drain();
    expect(await take(c, alice, "a-1")).toEqual({ ok: true, value: null });
    // Her claim for that very run is refused the same way: the run is the session's.
    const own = await c.dispatcher.claimRun(
      runId,
      alice.node,
      { claimId: "a-2", free: 1, waitMs: 0 },
      new AbortController().signal,
    );
    expect(own).toEqual({ ok: true, value: null });
    const session = await sessionWorker(c.dispatcher, SESSION);
    const other = await sessionWorker(c.dispatcher, "mcp-00000000-0000-4000-8000-000000000002");
    expect(await other.claimRun(runId, "o-1")).toEqual({ ok: true, value: null });
    // The hold ends (the session expired or was revoked): the run is anyone's again.
    held.delete(runId);
    const a = await take(c, alice, "a-3");
    expect(a.ok && a.value?.request.runId).toBe(runId);
    expect(await session.claimRun(runId, "s-1")).toEqual({ ok: true, value: null });
  });

  it("shares a held fanout's branches out to the held worker's claims only", async () => {
    const held = new Map<string, NodeId>();
    const c = await coordinatorFor({
      factory: await factory(),
      workflow: "acme.fanout",
      ttlMs: TTL,
      heldFor: (runId) => held.get(runId),
    });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    held.set(runId, SESSION);
    await c.t.drain();
    expect(await take(c, alice, "a-1")).toEqual({ ok: true, value: null });
    const session = await sessionWorker(c.dispatcher, SESSION);
    const first = await session.claimRun(runId, "s-1");
    const second = await session.claimRun(runId, "s-2");
    expect([first, second].map((r) => r.ok && r.value?.request.stage.branch)).toEqual(["b1", "b2"]);
    expect(await take(c, alice, "a-2")).toEqual({ ok: true, value: null });
  });

  it("lets a hold placed while a claim is prepared win: that claim hands its lease back, and the held worker gets the attempt", async () => {
    const held = new Map<string, NodeId>();
    const asked: { runId: string; tx: boolean }[] = [];
    const c = await coordinatorFor({
      factory: await factory([plain]),
      workflow: "acme.plain",
      ttlMs: TTL,
      // The shape of `factorySessions(store, clock).heldFor`: read in the caller's transaction.
      heldFor: async (runId, tx) => {
        asked.push({ runId, tx: tx !== undefined });
        return held.get(runId);
      },
    });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    await c.t.drain();
    // Alice's claim picks the run while nothing holds it; then, while it is prepared (the grant
    // check that comes after the candidates are chosen), a session is issued for the run.
    c.hooks.checking = () => {
      held.set(runId, SESSION);
    };
    expect(await take(c, alice, "a-1")).toEqual({ ok: true, value: null });
    // The final admission read the hold in its own transaction, and handed the lease back.
    expect(asked.some((a) => a.runId === runId && a.tx)).toBe(true);
    const events = await c.t.events(runId);
    const granted = ofType(events, "lease.granted").map(
      (e) => (e.payload as { leaseId: string; worker: string }).worker,
    );
    expect(granted).toEqual(["alice-mbp"]);
    expect(ofType(events, "lease.released")).toHaveLength(1);
    expect((await c.t.view(runId)).current).toMatchObject({ kind: "agent", phase: "ready" });
    // The attempt is offered again at once, to the session's worker only.
    expect(await take(c, alice, "a-2")).toEqual({ ok: true, value: null });
    const session = await sessionWorker(c.dispatcher, SESSION);
    const a = await session.claimRun(runId, "s-1");
    expect(a.ok && a.value?.lease.fence.holder).toBe(SESSION);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("holds a run for nobody while its lookup fails, and says so", async () => {
    let failing = true;
    const c = await coordinatorFor({
      factory: await factory([plain]),
      workflow: "acme.plain",
      ttlMs: TTL,
      heldFor: () => {
        if (failing) throw new Error("the session table can't be read");
        return undefined;
      },
    });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    await c.t.drain();
    expect(await take(c, alice, "a-1")).toEqual({ ok: true, value: null });
    expect(c.errors.map((e) => String(e))).toContain("Error: the session table can't be read");
    failing = false;
    const a = await take(c, alice, "a-2");
    expect(a.ok && a.value?.request.runId).toBe(runId);
  });
});

describe("R3f M2: a branch's report a cold coordinator can't decide yet is refused as retryable", () => {
  it("records nothing while the run's pinned config can't be loaded, and the retry once it can", async () => {
    const { c, alice, runId, a } = await twoBranches();
    const digest = (await c.t.view(runId)).configDigest;
    // The blob store can't serve the run's pinned config, and a new process has none cached.
    const blobs = c.t.blobs;
    const get = blobs.get.bind(blobs);
    let withheld = true;
    blobs.get = async (hash) => (withheld && hash === digest ? null : get(hash));
    await c.restart();
    await alice.hello();
    const ref = a.request.pushRef ?? "";
    c.git.push(a.access.git?.id ?? "", ref, sha(1));
    const outcome = alice.change(a.request, sha(1));
    const first = await alice.report(a.lease.fence, outcome);
    expect(first).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(first.ok ? undefined : first.error.retryAfterMs).toBeGreaterThan(0);
    // Nothing says it was decided: no receipt, no head, no event, and the branch still runs.
    expect(await c.t.engine.core.receipt(`outcome:${a.lease.leaseId}`)).toBeUndefined();
    expect(await c.dispatcher.acceptedHead(runId, ref)).toBeUndefined();
    const before = await c.t.events(runId);
    expect(branchEvents(before, "stage.submitted", "b1")).toHaveLength(0);
    expect(branchEvents(before, "fanout.branch_completed", "b1")).toHaveLength(0);
    const leased = (await c.t.view(runId)).fanout?.branches.find((b) => b.branch === "b1");
    expect(leased).toMatchObject({ phase: "leased", lease: { leaseId: a.lease.leaseId } });
    // The config can be read again: the same report is recorded, once, and makes the head.
    withheld = false;
    expect(await alice.report(a.lease.fence, outcome)).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, duplicate: false },
    });
    expect(await alice.report(a.lease.fence, outcome)).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, duplicate: true },
    });
    const after = await c.t.events(runId);
    expect(branchEvents(after, "stage.submitted", "b1")).toHaveLength(1);
    expect(branchEvents(after, "fanout.branch_completed", "b1")).toHaveLength(1);
    expect(await c.dispatcher.acceptedHead(runId, ref)).toMatchObject({
      sha: sha(1),
      leaseId: a.lease.leaseId,
    });
    const receipt = await c.t.engine.core.receipt(`outcome:${a.lease.leaseId}`);
    expect(receipt?.events.length).toBeGreaterThan(0);
    expect((await c.t.checkLog()).matches).toBe(true);
  });
});

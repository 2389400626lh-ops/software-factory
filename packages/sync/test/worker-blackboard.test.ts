/**
 * The blackboard over `WORKER_ROUTES` (P2-32b, on P2-37's `Dispatcher.blackboard`): fanout
 * branches on two workers read the run's board and append notes under their own leases, through
 * the worker's client and the JSON loopback; a note whose answer was lost lands once; the
 * routes' fence and authentication checks.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import { compileFactory, type FactoryDocument } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { factoryYaml, loadAgent, runnerYaml } from "../../workflow/test/fixture.ts";
import {
  type InboundPeerRequest,
  NODE_HEADER,
  type PeerIdentity,
  WORKER_ROUTES,
  type WorkerBlackboard,
} from "../src/contract.ts";
import { workerRoutes } from "../src/worker-routes.ts";
import { coordinatorFor, implementFlow, workerFor } from "./worker-harness.ts";

const ofType = (events: FactoryEvent[], type: string) => events.filter((e) => e.type === type);

const fanoutFlow = (share: "blackboard" | "none"): FactoryDocument => ({
  file: `.factory/workflows/fanout-${share}.yaml`,
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: `acme.fanout-${share}`, version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        {
          id: "generate",
          kind: "fanout",
          width: 2,
          share,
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
});

async function start() {
  const pools = {
    local: { providers: [{ type: "docker", isolation: "container" }], max_concurrent_runs: 8 },
  };
  const compiled = await compileFactory(
    [
      factoryYaml({ pools }),
      runnerYaml,
      implementFlow,
      fanoutFlow("blackboard"),
      fanoutFlow("none"),
    ],
    { loadAgent },
  );
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  const c = await coordinatorFor({ factory: compiled.value });
  let n = 0;
  const submit = async (workflow: string) => {
    n += 1;
    const runId = await c.t.submit({
      workflow,
      dedupeKey: `acme/app#${300 + n}`,
      source: { type: "github.issue", externalId: `#${300 + n}`, deliveryId: `bb-${n}` },
    });
    await c.t.drain();
    return runId;
  };
  const alice = workerFor(c, "alice-mbp");
  const bob = workerFor(c, "bob-mbp");
  await alice.hello();
  await bob.hello();
  return { c, alice, bob, submit };
}

async function lease(w: ReturnType<typeof workerFor>, claimId: string) {
  const r = await w.claim(claimId);
  if (!r.ok || !r.value) throw new Error(`no assignment: ${JSON.stringify(r)}`);
  return r.value;
}

describe("the blackboard over the worker routes", () => {
  it("lets each branch read the board and append over the revision it read, under its own lease", async () => {
    const { c, alice, bob, submit } = await start();
    const runId = await submit("acme.fanout-blackboard");
    const a = await lease(alice, "a-1");
    const b = await lease(bob, "b-1");
    expect([a.request.stage.branch, b.request.stage.branch]).toEqual(["b1", "b2"]);
    const board = (w: typeof alice) => w.service.blackboard;
    expect(await board(bob).read(bob.node, b.lease.fence)).toEqual({
      ok: true,
      value: { notes: [] },
    });
    const text = "Memoizing breaks on multi-byte quotes; don't retry.";
    // The first answer is lost on the way back; the retry lands once, with that answer.
    alice.link.loseOn(WORKER_ROUTES.blackboardAppend);
    expect(await board(alice).append(alice.node, a.lease.fence, { text })).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    const first = await board(alice).append(alice.node, a.lease.fence, { text });
    if (!first.ok) throw new Error(JSON.stringify(first));
    expect(first.value.noteId).toBe("n_01");
    const read = await board(bob).read(bob.node, b.lease.fence);
    expect(read).toEqual({
      ok: true,
      value: {
        notes: [expect.objectContaining({ noteId: "n_01", branch: "b1", text })],
        digest: first.value.digest,
      },
    });
    // Bob writes over what he read; Alice's next note over the revision she read is refused.
    const second = await board(bob).append(bob.node, b.lease.fence, {
      text: "Profile: 61% of time in quote scanning.",
      previousDigest: first.value.digest,
    });
    expect(second).toMatchObject({ ok: true, value: { noteId: "n_02" } });
    expect(
      await board(alice).append(alice.node, a.lease.fence, {
        text: "Trying a table-driven scanner.",
        previousDigest: first.value.digest,
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_report" } });
    // Her first note again still gets its first answer.
    expect(await board(alice).append(alice.node, a.lease.fence, { text })).toEqual(first);
    const notes = ofType(await c.t.events(runId), "blackboard.note_appended").map(
      (e) => e.payload as { noteId: string; branch: string; previousDigest?: string },
    );
    expect(notes.map((n) => [n.noteId, n.branch])).toEqual([
      ["n_01", "b1"],
      ["n_02", "b2"],
    ]);
    expect(notes[1]?.previousDigest).toBe(first.value.digest);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("pages the board through the routes: after, limit and next (P2-R3a L1)", async () => {
    const { alice, bob, submit } = await start();
    await submit("acme.fanout-blackboard");
    const a = await lease(alice, "a-1");
    const b = await lease(bob, "b-1");
    const board = alice.service.blackboard;
    let digest: string | undefined;
    for (let i = 1; i <= 5; i += 1) {
      const r = await board.append(alice.node, a.lease.fence, {
        text: `note ${i}`,
        ...(digest ? { previousDigest: digest } : {}),
      });
      if (!r.ok) throw new Error(JSON.stringify(r));
      digest = r.value.digest;
    }
    const seen: string[] = [];
    let after: string | undefined;
    for (let pages = 0; pages < 5; pages += 1) {
      const page = await bob.service.blackboard.read(bob.node, b.lease.fence, {
        limit: 2,
        ...(after ? { after } : {}),
      });
      if (!page.ok) throw new Error(JSON.stringify(page));
      expect(page.value.notes.length).toBeLessThanOrEqual(2);
      expect(page.value.digest).toBe(digest);
      seen.push(...page.value.notes.map((n) => n.text));
      after = page.value.next;
      if (!after) break;
    }
    expect(seen).toEqual(["note 1", "note 2", "note 3", "note 4", "note 5"]);
  });

  it("refuses another worker's lease, a run's own lease, a board not shared, and an ended lease", async () => {
    const { c, alice, bob, submit } = await start();
    await submit("acme.fanout-blackboard");
    const a = await lease(alice, "a-1");
    const b = await lease(bob, "b-1");
    const board = alice.service.blackboard;
    // Bob's lease, named by Alice: the routes act for the worker the transport proved.
    for (const call of [
      board.read(alice.node, b.lease.fence),
      board.append(alice.node, b.lease.fence, { text: "mine now" }),
      bob.service.blackboard.read(alice.node, a.lease.fence),
    ])
      expect(await call).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    // A forged fence for Alice's own stream at another epoch is no lease of hers.
    const forged: Fence = { ...a.lease.fence, epoch: a.lease.fence.epoch + 1 };
    expect(await board.read(alice.node, forged)).toMatchObject({ ok: false });
    // A run's own lease, and a branch of a fanout that doesn't share one.
    await submit("acme.implement");
    await submit("acme.fanout-none");
    const plain = await lease(alice, "a-2");
    expect(plain.lease.fence.stream).not.toContain("/b");
    const alone = await lease(alice, "a-3");
    expect(alone.request.stage.branch).toBe("b1");
    for (const fence of [plain.lease.fence, alone.lease.fence]) {
      expect(await board.read(alice.node, fence)).toMatchObject({
        ok: false,
        error: { code: "not_allowed" },
      });
      expect(await board.append(alice.node, fence, { text: "x" })).toMatchObject({
        ok: false,
        error: { code: "not_allowed" },
      });
    }
    // Once a lease has ended, its board is closed to it.
    expect((await alice.service.release(alice.node, a.lease.fence, "shutdown")).ok).toBe(true);
    expect(await board.read(alice.node, a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    expect(await board.append(alice.node, a.lease.fence, { text: "late" })).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    expect(ofType(await c.t.events(a.request.runId), "blackboard.note_appended")).toEqual([]);
  });

  it("checks who calls and what the body says before the dispatcher sees it", async () => {
    const { c, alice } = await start();
    const decoder = new TextDecoder();
    const call = async (peer: PeerIdentity, path: string, body: unknown) => {
      const request: InboundPeerRequest = {
        method: "POST",
        path,
        headers: { [NODE_HEADER]: peer.node, "content-type": "application/json" },
        body: new TextEncoder().encode(JSON.stringify(body)),
        signal: new AbortController().signal,
      };
      const r = await c.routes().handle(peer, request);
      return { status: r.status, body: JSON.parse(decoder.decode(r.body)) };
    };
    const fence: Fence = { stream: "run:r_x/b1", holder: alice.node, epoch: 1, generation: 1 };
    // Only a worker may use the worker routes.
    const replica: PeerIdentity = { ...alice.identity, roles: ["replica"] };
    expect((await call(replica, WORKER_ROUTES.blackboardRead, { fence })).status).toBe(403);
    // A body without a fence, or a note without its text, is malformed.
    for (const [path, body] of [
      [WORKER_ROUTES.blackboardRead, {}],
      [WORKER_ROUTES.blackboardAppend, { fence }],
      [WORKER_ROUTES.blackboardAppend, { fence, note: { text: 7 } }],
      [WORKER_ROUTES.blackboardAppend, { fence, note: { text: "x", previousDigest: 1 } }],
      // A page names a cursor (a page's `next`) to start after, and a positive whole number of notes.
      [WORKER_ROUTES.blackboardRead, { fence, after: 3 }],
      [WORKER_ROUTES.blackboardRead, { fence, limit: 0 }],
      [WORKER_ROUTES.blackboardRead, { fence, limit: 2.5 }],
    ] as const)
      expect(await call(alice.identity, path, body)).toMatchObject({
        status: 400,
        body: { ok: false, error: { code: "invalid" } },
      });
    // A lease the coordinator never granted is refused as the dispatcher refuses it.
    expect(await call(alice.identity, WORKER_ROUTES.blackboardRead, { fence })).toMatchObject({
      status: 409,
      body: { ok: false, error: { code: "stale_fence" } },
    });
    // The dispatcher serves what the worker's client calls (checked when this compiles).
    const served: WorkerBlackboard = c.t.scheduler.workers.blackboard;
    expect(served).toBe(c.t.scheduler.workers.blackboard);
    // A service without a blackboard doesn't serve the routes.
    const { blackboard: _, ...without } = c.t.scheduler.workers;
    const bare = workerRoutes(without);
    const r = await bare.handle(alice.identity, {
      method: "POST",
      path: WORKER_ROUTES.blackboardRead,
      headers: {},
      body: new TextEncoder().encode(JSON.stringify({ fence })),
      signal: new AbortController().signal,
    });
    expect(r.status).toBe(404);
  });
});

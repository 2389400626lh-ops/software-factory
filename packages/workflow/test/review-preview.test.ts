import { expect, it } from "vitest";
import type { ReviewRuntime } from "../src/dispatch/review-previews.ts";
import { leaseRecords } from "../src/dispatch-records.ts";
import {
  compileFactory,
  decideRun,
  type FactoryDocument,
  type Result,
  runStream,
  userActor,
} from "../src/index.ts";
import { stagedReviewCatalog } from "./control-review-fixture.ts";
import { coordinatorFor, HELLO } from "./dispatch-harness.ts";
import { factoryYaml, loadAgent } from "./fixture.ts";
import { directoryOption, NODE, PRIYA, PROOF, RHEA, seedTeam } from "./team-fixture.ts";

function value<T, E>(r: Result<T, E>) {
  if (!r.ok) throw Error(JSON.stringify(r.error));
  return r.value;
}
const doc = (kind: string, name: string, spec: Record<string, unknown>): FactoryDocument => ({
  file: `.factory/${name}.yaml`,
  data: {
    apiVersion: "factory/v1beta1",
    kind,
    metadata: { name, ...(kind === "WorkflowTemplate" ? { version: 1 } : {}) },
    spec,
  },
});
it("leases a pending change fetch-only, coalesces requests and closes the exact viewer fence before dropping its database", async () => {
  const flow = doc("WorkflowTemplate", "acme.review", {
    artifacts: { change: { type: "git/change" } },
    approvals: { review: { approvers: { static: ["user:rhea.reviewer"] }, binds_to: "change" } },
    stages: [
      {
        id: "edit",
        kind: "agent",
        agent: "edit",
        permissions: "workspace_write",
        outputs: ["change"],
      },
      { id: "review", kind: "approval", policy: "review" },
    ],
  });
  const runner = doc("Runner", "default", {
    environment: { image: "node:24" },
    preview: { port: 3000, command: "test-app" },
  });
  const factory = value(await compileFactory([factoryYaml(), runner, flow], { loadAgent }));
  const c = await coordinatorFor({
    factory,
    workflow: "acme.review",
    engine: { directory: directoryOption },
  });
  await seedTeam(c.t.engine);
  const w = c.worker("test-worker", { tailnetNames: ["preview.test"] });
  await w.live.hello(w.node, { ...HELLO, reviewPreview: true });
  const run = await c.submit({ requester: PRIYA });
  await c.t.drain();
  const attempt = await w.assigned("agent");
  const headSha = "1".repeat(40);
  if (!attempt.access.git || !attempt.request.pushRef) throw Error("Missing attempt git grant.");
  c.git.push(attempt.access.git.id, attempt.request.pushRef, headSha);
  value(await w.report(attempt.lease.fence, w.change(attempt.request, headSha)));
  await c.t.drain();
  const v = await c.t.view(run);
  expect(v.status).toBe("awaiting_approval");
  if (!v.artifacts.change) throw Error("Missing change.");
  const target = { artifactHash: v.artifacts.change.hash, headSha };
  const who = { actor: RHEA, proof: PROOF.rhea };
  const directory = (await c.t.engine.runAndDirectory(run)).directory;
  const queue = (requestedBy: typeof RHEA, index: number) => ({
    runId: `other_${index}`,
    reviewId: `rv_other_${index}`,
    requestedBy,
    ...target,
    stage: attempt.request.stage,
    state: "queued" as const,
    expiresAt: c.clock.now + 300000,
  });
  const request = {
    type: "review",
    op: "start",
    by: RHEA,
    proof: PROOF.rhea,
    request: { ...target, key: "capacity" },
    reviewId: "rv_capacity",
  } as const;
  for (const rows of [
    [queue(RHEA, 0), queue(RHEA, 1)],
    Array.from({ length: 5 }, (_, n) => queue({ ...PRIYA, id: `requester_${n}` }, n)),
  ]) {
    const over = decideRun(
      request,
      v,
      runStream(run),
      userActor(RHEA),
      c.clock.now,
      c.t.engine.deps,
      directory,
      { reviews: rows },
    );
    expect(over).toMatchObject({ refusal: { code: "not_applicable" } });
  }
  stagedReviewCatalog(c.t.engine);
  // Supply the pinned optional hook after schema validation until P3-27 registers RunnerPreview.db_branch.
  await leaseRecords(c.t.store).update(attempt.lease.leaseId, (rec) => {
    const preview = rec.request.runner.spec.preview;
    if (!preview) throw Error("Missing runner preview.");
    Object.assign(preview, { db_branch: { hook: "test_db" } });
    return rec;
  });
  const reviews = c.dispatcher.reviews,
    destroyed: string[] = [];
  let canDrop = false;
  const dropped: string[] = [];
  const runtime: ReviewRuntime = {
    supports: () => true,
    database: (hook) =>
      hook !== "test_db"
        ? undefined
        : {
            ensure: async ({ reviewId, headSha: sha, expiresAt }) => {
              const row = (await c.t.view(run)).reviews?.[reviewId];
              expect(row).toMatchObject({ state: "starting", hook, expiresAt });
              expect(sha).toBe(headSha);
              return { branchId: "test-branch", binding: Buffer.from("test-token-preview-branch") };
            },
            drop: async ({ reviewId }) => {
              expect((await c.t.view(run)).reviews?.[reviewId]?.cleanup).toBe(true);
              if (!canDrop) throw Error("Retry simulated provider outage.");
              dropped.push(reviewId);
            },
          },
    bind: async (_worker, _fence, _id, binding) => {
      expect(Buffer.from(binding).toString()).toBe("test-token-preview-branch");
    },
    destroy: async (_w, _f, id) => {
      destroyed.push(id);
    },
  };
  reviews.configure(runtime);
  const start = (key: string) => reviews.start(run, who, { ...target, key });
  const [r, s] = await Promise.all([start("one"), start("two")]);
  const id = value(r).reviewId;
  expect(value(s).reviewId).toBe(id);
  expect(value(r).url).toBeUndefined();
  expect(value(r).expiresAt - c.clock.now).toBe(300000);
  const work = await c.submit({ requester: PRIYA });
  await c.t.drain();
  expect(
    value(await reviews.claim(w.node, { claimId: "while-agent-ready", waitMs: 0, free: 1 })),
  ).toBeNull();
  const high = await w.assigned("priority-agent");
  expect(high.request.runId).toBe(work);
  const nextHead = "2".repeat(40);
  if (!high.access.git || !high.request.pushRef) throw Error("Missing priority grant.");
  c.git.push(high.access.git.id, high.request.pushRef, nextHead);
  value(await w.report(high.lease.fence, w.change(high.request, nextHead)));
  await c.t.drain();
  const a = value(await reviews.claim(w.node, { claimId: "review", waitMs: 0, free: 1 }));
  if (!a) throw Error("No review assignment.");
  expect(a.target).toEqual(target);
  expect(c.git.opened.at(-1)?.pushRefs).toEqual([]);
  expect(Object.keys(a).sort()).toEqual(
    ["claimId", "reviewId", "runId", "stage", "lease", "target", "repo", "runner", "fetch"].sort(),
  );
  const f = a.lease.fence;
  expect(
    (await reviews.publish(w.node, f, { port: 3000, url: "https://foreign.test:7400" })).ok,
  ).toBe(false);
  const { previewId } = value(
    await reviews.publish(w.node, f, { port: 3000, url: "https://preview.test:7400" }),
  );
  expect(value(await reviews.viewer(w.node, f, { previewId, identity: NODE.rhea })).allowed).toBe(
    true,
  );
  expect(
    value(await reviews.viewer(w.node, f, { previewId: "other", identity: NODE.rhea })).allowed,
  ).toBe(false);
  expect(
    value(
      await reviews.viewer(w.node, f, {
        previewId,
        identity: { kind: "tailnet", login: "tag:worker" },
      }),
    ).allowed,
  ).toBe(false);
  expect((await reviews.viewer("other", f, { previewId, identity: NODE.rhea })).ok).toBe(false);
  expect((await reviews.listing(run)).previews).toMatchObject([
    { previewId, review: { ...target, reviewId: id } },
  ]);
  value(await reviews.stop(run, who, id));
  expect((await reviews.listing(run)).previews).toEqual([]);
  expect(destroyed).toContain(id);
  expect((await c.t.view(run)).reviews?.[id]?.cleanup).toBe(true);
  expect(JSON.stringify(await c.t.events(run))).not.toContain("test-token-preview-branch");
  expect((await reviews.viewer(w.node, f, { previewId, identity: NODE.rhea })).ok).toBe(false);
  expect(value(await start("two")).state).toBe("closed");
  expect(
    (await reviews.start(run, who, { ...target, headSha: "2".repeat(40), key: "two" })).ok,
  ).toBe(false);
  await c.restart();
  stagedReviewCatalog(c.t.engine);
  c.dispatcher.reviews.configure(runtime);
  canDrop = true;
  await c.dispatcher.reviews.sweep();
  expect(dropped).toEqual([id]);
  expect((await c.t.view(run)).reviews?.[id]?.cleanup).toBeUndefined();
});

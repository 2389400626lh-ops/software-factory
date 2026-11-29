import { expect, it } from "vitest";
import type { Result } from "../src/contract.ts";
import { userActor } from "../src/engine.ts";
import { memoryBlobStore, restrictedControlAudit } from "../src/simple.ts";
import { foldRun, type RunView } from "../src/state.ts";
import { stagedReviewCatalog } from "./control-review-fixture.ts";
import { coordinatorFor, HELLO } from "./dispatch-harness.ts";
import { directoryOption, MAX, PRIYA, PROOF, seedTeam } from "./team-fixture.ts";

function value<T, E>(r: Result<T, E>) {
  if (!r.ok) throw Error(JSON.stringify(r.error));
  return r.value;
}

it("serializes controllers, suspends non-git lanes before attribution, journals private commands, and retains both contributors on replay", async () => {
  const c = await coordinatorFor({ engine: { directory: directoryOption } });
  await seedTeam(c.t.engine);
  const worker = c.worker("test-worker");
  await worker.live.hello(worker.node, { ...HELLO, commandControl: true });
  const run = await c.submit({ requester: PRIYA });
  await c.t.drain();
  const { lease, request } = await worker.assigned("claim");
  stagedReviewCatalog(c.t.engine);
  const control = c.dispatcher.control;
  const lanes: string[] = [];
  const blobs = memoryBlobStore();
  control.configure({
    supports: () => true,
    suspend: async (_f, _r, which) => {
      lanes.push(...which);
    },
    restore: async () => {
      lanes.push("restored");
    },
    terminate: async () => {},
    audit: restrictedControlAudit(blobs),
  });
  const caller = { actor: PRIYA, proof: PROOF.priya },
    other = { actor: MAX, proof: PROOF.max };
  const openStreams = new Set<string>();
  for (const lane of ["model", "mcp_gateway", "factory_mcp"] as const) {
    openStreams.add(lane);
    expect(
      await control.enterCredentialLane(lease.leaseId, lane, async () => {
        openStreams.delete(lane);
      }),
    ).toBeTypeOf("function");
  }
  const [a, b] = await Promise.all([
    control.take(run, caller, { leaseId: lease.leaseId, key: "one" }),
    control.take(run, other, { leaseId: lease.leaseId, key: "two" }),
  ]);
  expect([a, b].filter((x) => x.ok)).toHaveLength(1);
  const first = a.ok ? caller : other,
    second = a.ok ? other : caller;
  const h = value(a.ok ? a : b);
  const ref = { leaseId: lease.leaseId, controlId: h.controlId };
  const cmd = { ...ref, key: "cmd", command: "pwd" };
  expect((await control.command(run, first, cmd)).ok).toBe(false);
  expect((await worker.report(lease.fence, worker.change(request, "1".repeat(40)))).ok).toBe(false);
  value(await control.reply(worker.node, lease.fence, { ...ref, op: "paused" }));
  expect(openStreams.size).toBe(0);
  for (const lane of ["model", "mcp_gateway", "factory_mcp"] as const)
    expect(await control.enterCredentialLane(lease.leaseId, lane, async () => {})).toBeUndefined();
  expect(lanes).toEqual(["model", "mcp_gateway", "factory_mcp"]);
  expect((await c.t.view(run)).contributors).toEqual([first.actor]);
  expect(value(await control.command(run, first, cmd))).toEqual({ seq: 1 });
  expect((await control.command(run, first, { ...cmd, key: "another" })).ok).toBe(false);
  const signal = new AbortController().signal;
  const sent = value(await control.poll(worker.node, lease.fence, 1, 0, signal));
  expect(sent.directive).toMatchObject({ op: "exec", command: "pwd", seq: 1 });
  const output = { ...ref, op: "output", seq: 1, chunk: 1, text: "/workspace" } as const;
  value(await control.reply(worker.node, lease.fence, output));
  expect(value(await control.output(run, first, h.controlId, 0))[0]?.data).toEqual(output);
  value(await control.reply(worker.node, lease.fence, { ...ref, op: "done", seq: 1, exitCode: 0 }));
  expect((await control.output(run, second, h.controlId, 0)).ok).toBe(false);
  value(await control.release(run, first, { ...ref, key: "end", disposition: "resume" }));
  expect(
    value(await control.poll(worker.node, lease.fence, sent.cursor, 0, signal)).directive?.op,
  ).toBe("quiesce");
  value(await control.reply(worker.node, lease.fence, { ...ref, op: "quiesced" }));
  expect(
    value(await control.poll(worker.node, lease.fence, sent.cursor + 1, 0, signal)).directive?.op,
  ).toBe("resume");
  expect(lanes.at(-1)).toBe("restored");
  expect(
    (await control.take(run, second, { leaseId: lease.leaseId, key: "before-resume-ack" })).ok,
  ).toBe(false);
  value(await control.poll(worker.node, lease.fence, sent.cursor + 2, 0, signal));
  const next = value(await control.take(run, second, { leaseId: lease.leaseId, key: "again" }));
  value(
    await control.reply(worker.node, lease.fence, {
      ...ref,
      controlId: next.controlId,
      op: "paused",
    }),
  );
  const cancel = await c.t.engine.handle({
    stream: `run:${run}`,
    key: "cancel",
    actor: userActor(caller.actor),
    body: {
      type: "action",
      actor: caller.actor,
      action: { kind: "cancel" },
      authenticatedBy: caller.proof,
    },
  });
  expect(cancel.ok).toBe(true);
  await control.sweep();
  const log = await c.t.events(run);
  expect(log.findLast((e) => String(e.type) === "session.control_released")).toMatchObject({
    actor: { kind: "system", component: "scheduler" },
    payload: { reason: "lease_lost", holder: second.actor },
  });

  const replay = log.reduce<RunView | null>(foldRun, null);
  expect(replay?.contributors).toEqual([first.actor, second.actor]);
  expect(JSON.stringify(log)).not.toContain("/workspace");
  expect(JSON.stringify(log)).not.toContain('"pwd"');
  expect(
    log.filter((e) => e.type === "artifact.recorded" && Number(e.typeVersion) === 2),
  ).toHaveLength(3);
});

it("never redelivers an ambiguous exec and keeps worker renewal independent of the human deadline", async () => {
  const c = await coordinatorFor({ ttlMs: 300000, engine: { directory: directoryOption } });
  await seedTeam(c.t.engine);
  const w = c.worker("test-worker");
  await w.live.hello(w.node, { ...HELLO, commandControl: true });
  const run = await c.submit({ requester: PRIYA });
  await c.t.drain();
  const { lease } = await w.assigned("claim");
  stagedReviewCatalog(c.t.engine);
  const control = c.dispatcher.control;
  let terminated = false;
  control.configure({
    supports: () => true,
    suspend: async () => {},
    restore: async () => {
      throw Error("Unexpected resume.");
    },
    terminate: async () => {
      terminated = true;
    },
    audit: restrictedControlAudit(memoryBlobStore()),
  });
  const caller = { actor: PRIYA, proof: PROOF.priya };
  const hold = value(await control.take(run, caller, { key: "take", leaseId: lease.leaseId }));
  const ref = { leaseId: lease.leaseId, controlId: hold.controlId };
  const signal = new AbortController().signal;
  const pause = value(await control.poll(w.node, lease.fence, 0, 0, signal));
  value(await control.reply(w.node, lease.fence, { ...ref, op: "paused" }));
  c.clock.now += 10000;
  value(await w.live.renew(w.node, lease.fence));
  expect((await c.t.view(run)).control?.expiresAt).toEqual(hold.expiresAt);
  const heartbeat = value(await control.heartbeat(run, caller, ref));
  expect(heartbeat.expiresAt).toBeGreaterThan(hold.expiresAt);
  expect(heartbeat.maxExpiresAt).toBe(hold.maxExpiresAt);
  value(await control.command(run, caller, { ...ref, key: "one", command: "pwd" }));
  expect(
    value(await control.poll(w.node, lease.fence, pause.cursor, 0, signal)).directive?.op,
  ).toBe("exec");
  expect(
    value(await control.poll(w.node, lease.fence, pause.cursor, 0, signal)).directive?.op,
  ).toBe("quiesce");
  value(await control.reply(w.node, lease.fence, { ...ref, op: "quiesced" }));
  expect(terminated).toBe(true);
  expect((await c.t.view(run)).control?.reason).toBe("failed");
});

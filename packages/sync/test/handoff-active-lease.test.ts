import { orderedCommits, promoteIn, verifyJournal } from "@agentrail/core";
import { openSqlite } from "@agentrail/store";
import { expect, it } from "vitest";
import { handoffHandler } from "../src/handoff.ts";
import { coordinatorFor, workerFor } from "./worker-harness.ts";

const { open } = process.versions.bun
  ? await import("@agentrail/store/sqlite-bun")
  : await import("@agentrail/store/sqlite-node");

it("drains a claimed attempt, waits for a failed revocation and promotes at the sealed checkpoint", async () => {
  const source = await openSqlite(open, ":memory:");
  const dest = await openSqlite(open, ":memory:");
  try {
    const local = { node: "mini", key: "test-mini" },
      target = { node: "new", key: "test-successor" };
    const c = await coordinatorFor({
      store: source,
      core: { identity: { coordinator: local.node, key: local.key } },
    });
    const alice = workerFor(c, "alice-mbp");
    await alice.hello();
    const run = await c.submit();
    const claimed = await alice.claim("test-active");
    if (!claimed.ok || !claimed.value) throw Error("expected active assignment");
    const id = claimed.value.lease.leaseId;
    const workers = c.t.scheduler.workers;
    const core = c.t.engine.core;
    const req = {
      epoch: 1,
      operation: "test-handoff",
      successor: target,
      checkpoint: (await core.head())!,
    };
    const peer = { transport: "unix" as const, ...target, roles: ["standby" as const] };
    const post = handoffHandler(
      source,
      local,
      target,
      async (operation) => ({
        revoked: await workers.drainForHandoff(operation, c.clock.now + 60000),
        inFlight: [],
      }),
      () => c.clock.now,
    );
    c.plane.failRevokes(2);
    expect(await post(peer, req)).toMatchObject({
      ok: false,
      error: { code: "standby_not_ready" },
    });
    expect(await workers.lease(id)).toMatchObject({
      closed: { why: "released" },
      unrevoked: ["dataPlane"],
    });
    expect(await core.leases.claim("run:" + run, "test-worker", 100)).toMatchObject({
      ok: false,
      error: "not-authority",
    });
    expect(c.git.sessions()[0]?.closed).toBe(true);
    expect(c.models.token(c.models.nth(1))?.revoked).toBe(true);
    expect(c.broker.revoked).toContainEqual([run, id]);
    req.checkpoint = (await core.head())!;
    const sealed = await post(peer, req);
    if (!sealed.ok) throw Error(sealed.error.message);
    expect(c.plane.grants()[0]?.revoked).toBe(true);
    expect((await workers.lease(id))?.unrevoked).toBeUndefined();
    expect((await core.authority()).state).toBe("retired");
    await c.restart({ store: dest, core: { role: "replica" } });
    const replica = c.t.engine.core;
    const { authority } = await source.transaction(verifyJournal);
    expect((await replica.follow(authority)).ok).toBe(true);
    await source.transaction(async (tx) => {
      for await (const commit of orderedCommits(tx))
        expect((await replica.ingestCommit(commit, local.node)).ok).toBe(true);
    });
    expect(
      await dest.transaction((tx) =>
        promoteIn(tx, {
          epoch: 2,
          adopted: sealed.value.final,
          target,
          missing: [],
          now: c.clock.now,
        }),
      ),
    ).toMatchObject({ how: "handoff", epoch: 2 });
  } finally {
    await dest.close();
    await source.close();
  }
});

import {
  beginHandoff,
  orderedCommits,
  promoteIn,
  sealHandoff,
  verifyJournal,
} from "@agentrail/core";
import { openSqlite } from "@agentrail/store";
import { rebuildAcceptedHeads } from "@agentrail/workflow";
import { expect, it } from "vitest";
import {
  type PeerIdentity,
  promotionSourceLog,
  refQuery,
  SYNC_ROUTES,
  syncRoutes,
} from "../src/index.ts";
import { coordinatorFor, tick, workerFor } from "./worker-harness.ts";

const open = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

it("replays the lost seal reply, serves retired sync routes and reports an unchanged resumed head on the successor", async () => {
  const src = await openSqlite(open, ":memory:");
  const dest = await openSqlite(open, ":memory:");
  try {
    const local = { node: "mini", key: "test-mini" };
    const target = { node: "new", key: "test-new" };
    const c = await coordinatorFor({
      store: src,
      core: { identity: { coordinator: local.node, key: local.key } },
    });
    const alice = workerFor(c, "alice-mbp");
    await alice.hello();
    const run = await c.submit();
    const sha = "a1".repeat(20);
    alice.executor.script.push({ question: "Which branch?", push: sha });
    await alice.runner.poll();
    await alice.settle();
    await tick(c, 1);
    const old = c.t.engine.core;
    const req = {
      epoch: 1,
      checkpoint: (await old.head())!,
      successor: target,
      operation: "test-transfer",
    };
    await src.transaction((tx) => beginHandoff(tx, req, local, c.clock.now));
    // Capturing previously local head evidence advanced the frozen tip.
    req.checkpoint = (await old.head())!;
    const result = await src.transaction((tx) => sealHandoff(tx, req, local, [], c.clock.now));
    await c.restart();
    expect((await c.t.engine.core.authority()).state).toBe("retired");
    expect(await src.transaction((tx) => beginHandoff(tx, req, local))).toEqual(result);
    const hash = await c.t.blobs.put("held", "application/octet-stream");
    const routes = syncRoutes({
      log: promotionSourceLog(c.t.engine.core, "mini"),
      blobs: {
        store: c.t.blobs,
        referenced: async () => false,
        executionHeld: async (h) => h === hash,
      },
      clock: () => c.clock.now,
    });
    const peer: PeerIdentity = { transport: "unix", ...target, roles: ["standby"] };
    for (const [method, path] of [
      ["POST", SYNC_ROUTES.hello],
      ["GET", SYNC_ROUTES.log + "?" + refQuery(req.checkpoint)],
      [
        "GET",
        `/sync/v1/commits/${result.final.writer}/${result.final.seq}?chain=${result.final.chain}`,
      ],
      ["GET", "/sync/v1/blobs/" + hash],
    ] as const) {
      const reply = await routes.handle(peer, {
        method,
        path,
        headers: {},
        signal: new AbortController().signal,
        body: Buffer.from(
          JSON.stringify({ protocol: 1, version: "test", roles: ["standby"], clock: c.clock.now }),
        ),
      });
      expect(reply.status).toBe(200);
      if (method === "POST")
        expect(JSON.parse(Buffer.from(reply.body).toString()).value).toMatchObject({
          head: result.final,
          successor: target,
          state: "retired",
        });
    }
    await c.restart({ store: dest, core: { role: "replica" } });
    const replica = c.t.engine.core;
    const { authority } = await src.transaction(verifyJournal);
    expect((await replica.follow(authority)).ok).toBe(true);
    await src.transaction(async (tx) => {
      for await (const commit of orderedCommits(tx))
        expect((await replica.ingestCommit(commit, local.node)).ok).toBe(true);
    });
    await dest.transaction(async (tx) => {
      await promoteIn(tx, {
        epoch: 2,
        adopted: result.final,
        target,
        missing: [],
        now: c.clock.now,
      });
      await rebuildAcceptedHeads(tx);
    });
    await c.restart({ core: { identity: { coordinator: target.node, key: target.key } } });
    const v = await c.t.view(run);
    if (v.current.kind !== "question") throw new Error("expected question");
    await c.t.act(
      run,
      { kind: "answer", questionId: v.current.questionId, text: "main" },
      v.workItem.requester,
    );
    const bob = workerFor(c, "bob-mbp");
    await bob.hello();
    bob.executor.script.push({ unchanged: sha });
    await bob.runner.poll();
    await bob.settle();
    await tick(c, 1);
    expect(bob.errors).toEqual([]);
    expect((await c.t.view(run)).artifacts.change?.git?.commit).toBe(sha);
  } finally {
    await src.close();
    await dest.close();
  }
});

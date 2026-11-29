import { workerRoutes } from "@agentrail/sync";
import { expect, it } from "vitest";

it("dispatches review and control traffic only for the authenticated worker and its fence", async () => {
  const unexpected = async () => {
    throw Error("Unexpected worker call.");
  };
  const calls: string[] = [];
  const routes = workerRoutes({
    hello: unexpected,
    claim: unexpected,
    report: unexpected,
    renew: unexpected,
    pushes: unexpected,
    release: unexpected,
    admit() {},
    blobs: { read: unexpected, write: unexpected },
    async controlPoll(worker) {
      calls.push(worker);
      return { ok: true, value: { cursor: 0, directive: null } };
    },
    async controlReply(worker) {
      calls.push(worker);
      return { ok: true, value: { accepted: true } };
    },
    async reviewClaim(worker) {
      calls.push(worker);
      return { ok: true, value: null };
    },
  });
  const node = "verified-worker";
  const fence = { stream: "run:test", holder: node, epoch: 1, generation: 1 };
  async function call(path: string, body: unknown, roles: ("worker" | "replica")[] = ["worker"]) {
    return (
      await routes.handle(
        { node, key: "test-key", transport: "unix", roles },
        {
          path: `/sync/v1/worker/${path}`,
          method: "POST",
          headers: {},
          body: Buffer.from(JSON.stringify(body)),
          signal: new AbortController().signal,
        },
      )
    ).status;
  }
  expect(await call("control/poll", { fence, after: 0, waitMs: 0 })).toBe(200);
  expect(
    await call("control/reply", {
      fence,
      reply: { op: "paused", leaseId: "lease", controlId: "control" },
    }),
  ).toBe(200);
  expect(await call("reviews/claim", { claim: { claimId: "test", free: 1, waitMs: 0 } })).toBe(200);
  expect(
    await call("control/poll", { fence: { ...fence, holder: "other" }, after: 0, waitMs: 0 }),
  ).toBe(400);
  expect(await call("control/poll", { fence, after: 0, waitMs: 0 }, ["replica"])).toBe(403);
  expect(calls).toEqual([node, node, node]);
});

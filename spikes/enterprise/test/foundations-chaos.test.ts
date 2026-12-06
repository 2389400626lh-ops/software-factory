import { engine } from "@agentrail/core";
import { createScimEngine, memoryScimStore } from "@agentrail/directory";
import { createPlacementGuard, createPlacementRegistry, guardSinkCall } from "@agentrail/residency";
import { okResponse, WORKER_ROUTES, workerClient } from "@agentrail/sync";
import { type BrokerNotice, createNoticeNotifier, noticeSubject } from "@agentrail/transport-nats";
import { memoryStore } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { conformance } from "./check-fixture.ts";

const scope = { tenantId: "tenant-a", teamId: "team", cellId: "home", region: "eu", generation: 1 };
function registered() {
  const registry = createPlacementRegistry();
  registry.set({
    ...scope,
    status: "active",
    allowedRegions: ["eu", "us"],
    updatedAt: "2026-01-01",
  });
  return registry;
}
it("suspends every outbound sink on home-cell outage", async () => {
  const registry = registered();
  registry.suspendCell(scope.cellId);
  const calls: string[] = [];
  for (const sink of ["database", "kms", "queue", "worker"] as const) {
    const denied = await guardSinkCall(
      registry,
      scope,
      { sink, fence: { ...scope, cellId: "foreign", region: "us" } },
      () => calls.push(sink),
    );
    expect(denied).toMatchObject({ ok: false, code: "cell_suspended" });
  }
  expect(calls).toEqual([]);
});
it("deprovisions identical external IDs without accessing the other tenant", () => {
  const backing = memoryScimStore(),
    reads: string[] = [],
    writes: string[] = [];
  const directory = createScimEngine({
    authenticate: (token) => ({ tenantId: token, connectionId: "hr" }),
    store: {
      ...backing,
      read(tenant) {
        reads.push(tenant);
        return backing.read(tenant);
      },
      commit(tenant, ...args) {
        writes.push(tenant);
        return backing.commit(tenant, ...args);
      },
    },
  });
  function provision(tenant: string) {
    const r = directory.handle(tenant, {
      method: "POST",
      collection: "Users",
      body: { userName: "sam", externalId: "sam" },
    });
    expect(r.status).toBe(201);
    if (!r.body || !("id" in r.body)) throw Error("missing user");
    return r.body.id;
  }
  const a = provision("a"),
    b = provision("b");
  reads.length = writes.length = 0;
  expect(directory.handle("a", { method: "DELETE", collection: "Users", id: b }).status).toBe(404);
  expect(directory.handle("a", { method: "DELETE", collection: "Users", id: a }).status).toBe(204);
  expect(directory.isUserRevoked("a", a)).toBe(true);
  expect(new Set(reads)).toEqual(new Set(["a"]));
  expect(writes).toEqual(["a"]);
  expect(directory.isUserRevoked("b", b)).toBe(false);
  expect(directory.revocationGenerationFor("b", b)).toBe(0);
});
it("commits once across duplicate notices and a lost HTTPS reply", async () => {
  const store = memoryStore();
  const app = engine(store, "local", {
    projections: {},
    accepts: (e) => e.type === "work.claimed",
    decide: () => [{ type: "work.claimed", typeVersion: 1, payload: null }],
    intents: (e) =>
      e.type === "work.claimed" ? { effects: [{ key: e.id, request: "start" }] } : {},
  });
  const stream = {
    discard: "new",
    subjects: [noticeSubject(scope, "dispatch_wakeup"), noticeSubject(scope, "event_committed")],
  };
  const messages: BrokerNotice[] = [];
  const notifier = createNoticeNotifier({
    scope,
    placement: createPlacementGuard(registered()),
    stream,
    client: {
      binding: scope,
      readStreamConfig: async () => stream,
      publish: async (_, m) => {
        messages.push(m, m);
        return "stored";
      },
      pull: async () => {
        const m = messages[0];
        return (
          m && {
            ...m,
            ack: async () => {
              messages.shift();
            },
          }
        );
      },
    },
  });
  let posts = 0;
  const worker = workerClient({
    coordinator: { transport: "https", origin: "https://test-coordinator.invalid" },
    transport: {
      async request(peer, req) {
        expect(peer.transport).toBe("https");
        expect(req.path).toBe(WORKER_ROUTES.claim);
        const {
          claim: { claimId },
        } = JSON.parse(new TextDecoder().decode(req.body));
        await app.handle({
          key: claimId,
          stream: "queue",
          actor: { kind: "user", id: "test-worker" },
          body: null,
        });
        if (++posts === 1) return { ok: false, error: { code: "timeout", message: "lost reply" } };
        return { ok: true, value: okResponse(null) };
      },
    },
  });
  const consume = () =>
    notifier.consumeOne("dispatch_wakeup", "worker", {
      hasReceipt: async () => false,
      quarantine: async () => {
        throw Error("unexpected quarantine");
      },
      async reconcile(_scope, notice) {
        const result = await worker.claim(
          "worker",
          { claimId: notice.id, free: 1, waitMs: 0 },
          new AbortController().signal,
        );
        if (!result.ok) throw Error("retry HTTPS claim");
      },
    });
  try {
    await notifier.deliver({ request: { id: "one", kind: "dispatch_wakeup" } });
    await expect(consume()).rejects.toThrow("retry HTTPS claim");
    expect(await consume()).toBe("processed");
    expect(await consume()).toBe("processed");
    expect(posts).toBe(3);
    let effects = 0;
    expect((await app.dispatch(async () => ++effects)).status).toBe("recorded");
    expect((await app.dispatch(async () => ++effects)).status).toBe("idle");
    expect(effects).toBe(1);
    expect((await app.history()).filter((e) => e.type === "work.claimed")).toHaveLength(1);
  } finally {
    await store.close();
  }
});

conformance(
  "nats",
  "deduplicates redelivery and retried worker commands across scoped NATS accounts",
);
conformance("kubernetes", "denies CNI egress and canary access with divergent writable forks");
conformance("residency", "suspends a cell before dialing any foreign store, key, queue or worker");
conformance("scim", "deprovisioning fences existing credentials within the provisioning tenant");

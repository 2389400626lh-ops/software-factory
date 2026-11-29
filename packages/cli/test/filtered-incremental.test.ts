import type { Principal } from "@agentrail/contracts";
import { orderedCommits, promoteIn, resumeIn } from "@agentrail/core";
import type { EventStore } from "@agentrail/store";
import { FILTERED_BOOTSTRAP_STREAM, type PeerIdentity, SYNC_PREFIX } from "@agentrail/sync";
import {
  memoryBlobStore,
  memoryStore,
  SIMULATED,
  simpleApprovalPolicies,
  simpleBudgetPolicy,
  workflowEngine,
} from "@agentrail/workflow";
import { expect, it } from "vitest";
import { coordinatorFiltered, coordinatorFilteredDomain } from "../src/up-filtered.ts";
import { teamDirectory } from "../src/up-serve-workers.ts";

const now = Date.parse("2026-11-27T09:00:00.000Z");
const owner = { kind: "user", id: "sam.owner" } satisfies Principal;
const alice = "alice.chen";
const primary = { coordinator: "primary", key: "test-key-primary" };
const successor = { coordinator: "successor", key: "test-key-successor" };
const peer: PeerIdentity = {
  transport: "https",
  node: "reader",
  key: "sha256:" + "a".repeat(64),
  roles: ["filtered_replica"],
};

function fixture(identity = primary, replica = false) {
  const db = memoryStore();
  const positions: number[] = [];
  const eventsRead: string[] = [];
  const store: EventStore = {
    close: db.close,
    transaction: (work) =>
      db.transaction((tx) =>
        work({
          ...tx,
          async activatePromotion() {},
          async pending() {
            return [];
          },
          async get(bucket, key) {
            if (bucket === "commit" && key.startsWith("p:")) positions.push(Number(key.slice(2)));
            return tx.get(bucket, key);
          },
          async event(id) {
            eventsRead.push(id);
            return tx.event(id);
          },
        }),
      ),
  };
  const engine = workflowEngine({
    store,
    node: identity.coordinator,
    blobs: memoryBlobStore(),
    approvals: simpleApprovalPolicies(),
    budget: simpleBudgetPolicy(),
    effectors: [],
    identity: { owner, agent: SIMULATED.agent },
    clock: () => now,
    domains: [{ prefix: FILTERED_BOOTSTRAP_STREAM, domain: coordinatorFilteredDomain(store) }],
    directory: teamDirectory,
    core: { identity, ...(replica && { role: "replica" }) },
  });
  let n = 0;
  async function directory(body: Record<string, unknown>) {
    expect(
      await engine.core.handle({
        key: identity.coordinator + "-directory-" + ++n,
        stream: "directory",
        actor: owner,
        body: { ...body, authenticatedBy: { kind: "owner_socket" } } as never,
      }),
    ).toMatchObject({ ok: true });
  }
  const routes = () => coordinatorFiltered(engine, identity.coordinator, owner);
  const reopen = () => workflowEngine({ ...engine.options, core: { identity } });
  return { store, engine, directory, routes, reopen, positions, eventsRead };
}

type Handler = ReturnType<typeof coordinatorFiltered>;
function request(routes: Handler, path: string, body?: unknown) {
  return routes(peer, {
    method: body ? "POST" : "GET",
    path: SYNC_PREFIX + path,
    headers: {},
    signal: new AbortController().signal,
    body: body === undefined ? new Uint8Array() : Buffer.from(JSON.stringify(body)),
  });
}
async function hello(routes: Handler) {
  const welcome = await request(routes, "/hello", {
    roles: ["filtered_replica"],
    protocol: 1,
    version: "1",
    clock: Date.now(),
  });
  expect(welcome.status).toBe(200);
  return JSON.parse(Buffer.from(welcome.body).toString()).value.filteredHead as { stream: string };
}
async function initialize(f: ReturnType<typeof fixture>) {
  await f.directory({
    kind: "initialize",
    id: owner.id,
    github: { kind: "github", login: "sam", id: 1001 },
  });
  await f.directory({ kind: "add_user", user: { id: alice, roles: ["viewer"], identities: [] } });
  await f.directory({
    kind: "join_node",
    expires: now + 10000,
    binding: {
      node: peer.node,
      key: peer.key,
      role: "filtered_replica",
      pools: [],
      tags: [],
      userId: alice,
    },
  });
}

it("publishes identical bytes to full replay and only reads new events after bootstrap", async () => {
  const f = fixture();
  try {
    await initialize(f);
    const routes = f.routes();
    const { stream } = await hello(routes);
    const key = `filtered/v1/${stream}`;
    const rawCheckpoint = await f.store.transaction((tx) => tx.get("checkpoint", key));
    if (!rawCheckpoint) throw Error("missing filtered checkpoint");
    const prior = JSON.parse(rawCheckpoint) as { sourcePosition: number };
    await f.directory({
      kind: "add_user",
      user: { id: "new.reader", roles: ["viewer"], identities: [] },
    });
    f.positions.length = 0;
    f.eventsRead.length = 0;
    const incremental = await request(routes, "/filtered-log");
    expect(incremental.status).toBe(200);
    expect(f.positions).not.toHaveLength(0);
    expect(Math.min(...f.positions)).toBe(prior.sourcePosition);
    expect(f.eventsRead).toHaveLength(1);

    f.positions.length = 0;
    f.eventsRead.length = 0;
    expect((await request(routes, "/filtered-log")).body).toEqual(incremental.body);
    expect(f.positions).toEqual([]);
    expect(f.eventsRead).toEqual([]);

    // Copy only the authoritative journal. A new coordinator can reconstruct the same bytes.
    const replay = fixture(primary, true);
    try {
      for (const commit of await commits(f.store))
        expect(await replay.engine.core.ingestCommit(commit, primary.coordinator)).toMatchObject({
          ok: true,
        });
      const role = await f.store.transaction((tx) => tx.get("authority", "role"));
      if (!role) throw Error("missing coordinator role");
      await replay.store.transaction((tx) => tx.put("authority", "role", role));
      const rebuilt = await request(
        coordinatorFiltered(replay.reopen(), primary.coordinator, owner),
        "/filtered-log",
      );
      expect(rebuilt.status).toBe(200);
      expect(rebuilt.body).toEqual(incremental.body);
    } finally {
      await replay.store.close();
    }
  } finally {
    await f.store.close();
  }
});

function commits(store: EventStore) {
  return store.transaction(async (tx) => {
    const result = [];
    for await (const commit of orderedCommits(tx)) result.push(commit);
    return result;
  });
}

for (const { name, lost, saved } of [
  {
    name: "retains the stream when recovery includes the published filtered cut",
    lost: false,
    saved: true,
  },
  {
    name: "journals one replacement when recovery adopts below the published filtered cut",
    lost: true,
    saved: true,
  },
  {
    name: "journals one replacement when recovery has no published checkpoint",
    lost: true,
    saved: false,
  },
])
  it(name, async () => {
    const f = fixture();
    const standby = fixture(successor, true);
    try {
      await initialize(f);
      const routes = f.routes();
      const old = await hello(routes);
      const adopted = await f.engine.core.head();
      if (!adopted) throw Error("missing adopted cut");
      for (const commit of await commits(f.store))
        expect(await standby.engine.core.ingestCommit(commit, primary.coordinator)).toMatchObject({
          ok: true,
        });
      if (lost) {
        await f.directory({
          kind: "add_user",
          user: { id: "lost.reader", roles: ["viewer"], identities: [] },
        });
        expect((await request(routes, "/filtered-log")).status).toBe(200);
      }
      const key = `filtered/v1/${old.stream}`;
      const checkpoint = await f.store.transaction((tx) => tx.get("checkpoint", key));
      if (!checkpoint) throw Error("missing published checkpoint");
      const target = { node: successor.coordinator, key: successor.key };
      await standby.store.transaction(async (tx) => {
        if (saved) await tx.put("checkpoint", key, checkpoint);
        await promoteIn(tx, {
          target,
          adopted,
          epoch: 2,
          now,
          missing: [],
          fence: {
            operator: owner,
            confirmed: ["old_coordinator_stopped"],
            at: new Date(now).toISOString(),
          },
        });
        await resumeIn(tx, target, owner, [], now);
      });

      const engine = standby.reopen();
      const serve = coordinatorFiltered(engine, successor.coordinator, owner);
      const fresh = await hello(serve);
      expect(fresh.stream === old.stream).toBe(!lost);
      expect(await hello(serve)).toEqual(fresh);
      const begins = (await engine.core.history()).filter(
        (event) =>
          event.type === "sync.filtered_bootstrap" &&
          (event.payload as { kind: string }).kind === "begin",
      );
      expect(begins).toHaveLength(lost ? 2 : 1);
      if (lost) {
        expect(begins[1]?.payload).toMatchObject({
          kind: "begin",
          stream: fresh.stream,
          replaces: old.stream,
        });
        const stale = await request(serve, "/hello", {
          roles: ["filtered_replica"],
          protocol: 1,
          version: "1",
          clock: Date.now(),
          lastFiltered: old,
        });
        expect(stale.status).toBe(409);
        expect(JSON.parse(Buffer.from(stale.body).toString()).error.code).toBe("fork");
      }
    } finally {
      await f.store.close();
      await standby.store.close();
    }
  });

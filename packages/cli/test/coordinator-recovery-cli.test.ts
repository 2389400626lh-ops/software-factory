import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalPolicies } from "@agentrail/approvals";
import { budgetPolicy } from "@agentrail/budgets";
import {
  type CommitRef,
  type Domain,
  engine,
  orderedCommits,
  replayPrefix,
  verifyJournal,
} from "@agentrail/core";
import { type EventStore, openSqlite } from "@agentrail/store";
import { filteredStore, quarantineOrphans, SYNC_ROUTES, unixTransport } from "@agentrail/sync";
import { directoryBlobStore } from "@agentrail/verify";
import {
  blobLedger,
  createDispatcher,
  foldBlobEvent,
  hashBytes,
  memoryBlobStore,
  runBlobReferences,
  workflowEngine,
} from "@agentrail/workflow";
import { expect, it } from "vitest";
import { handoffCoordinator } from "../src/coordinator.ts";
import { installationKey } from "../src/coordinator-identity.ts";
import { runAsync } from "../src/main.ts";
import { checkAuthority, startServeWorkers } from "../src/up-serve-workers.ts";

const { open } = process.versions.bun
  ? await import("@agentrail/store/sqlite-bun")
  : await import("@agentrail/store/sqlite-node");
const old = { coordinator: "mini", key: "test-old" },
  by = { kind: "user" as const, id: "test-owner" };
const reasons = ["manual", "secret_detected"] as const;
const hashes = reasons.map((r) => hashBytes(r));
const domain: Domain<string, Record<string, never>> = {
  projections: {},
  accepts: () => true,
  decide(c) {
    if (c.body === "references")
      return [
        {
          type: "gate.result_recorded",
          typeVersion: 1,
          payload: { evidence: hashes.map((hash) => ({ hash })) },
        },
      ];
    return reasons.map((reason, i) => ({
      type: "artifact.tombstoned",
      typeVersion: 1,
      payload: { hash: hashes[i]!, reason },
    }));
  },
  intents: (e) =>
    e.type === "gate.result_recorded"
      ? {
          effects: ["one", "two", "three"].map((key) => ({
            key,
            request: { runId: "r_abc", actor: by, idempotencyKey: key },
          })),
        }
      : {},
};
async function copy(src: EventStore, to: EventStore) {
  await src.transaction(async (tx) => {
    const { authority } = await verifyJournal(tx);
    await to.transaction((t) => replayPrefix(t, domain, authority, orderedCommits(tx), Date.now()));
  });
}

async function installation(work: (root: string, key: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "sf-p3-f4-"));
  const vars = {
    XDG_CONFIG_HOME: join(root, "config"),
    FACTORY_STATE_DIR: join(root, "state"),
    FACTORY_OPERATOR_INVENTORY: join(root, "inventory.json"),
    FACTORY_FENCE_EVIDENCE: join(root, "fence.json"),
  };
  const previous = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    await mkdir(vars.FACTORY_STATE_DIR);
    const key = installationKey({ dir: join(vars.XDG_CONFIG_HOME, "agentrail") });
    if (!key.ok) throw Error(key.error);
    await writeFile(
      vars.FACTORY_OPERATOR_INVENTORY,
      JSON.stringify({
        version: 1,
        revision: 1,
        maxCapabilityLifetimeMs: 100,
        epochs: [{ epoch: 1, key: old.key, writer: "writer", status: "active" }],
        holders: [],
        candidates: [
          {
            node: "new",
            key: key.value.key,
            address: { transport: "unix", socketPath: "test.sock" },
          },
        ],
      }),
    );
    await writeFile(
      vars.FACTORY_FENCE_EVIDENCE,
      JSON.stringify({ revision: 1, coordinatorKey: old.key, isolated: true, holders: [] }),
    );
    await work(root, key.value.key);
  } finally {
    for (const [k, v] of Object.entries(previous))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    await rm(root, { recursive: true, force: true });
  }
}
it("recovers a behind standby, reviews effects, repairs bytes and imports the ahead replica's quarantine", () =>
  installation(async (root) => {
    const state = join(root, "state"),
      path = join(state, "replica.sqlite"),
      peerDir = join(root, "peer");
    await mkdir(peerDir);
    const src = await openSqlite(open, ":memory:"),
      standby = await openSqlite(open, path),
      peer = await openSqlite(open, join(peerDir, "replica.sqlite"));
    try {
      const app = engine(src, "writer", domain, Date.now, { identity: old });
      const command = (body: string) =>
        app.handle({ key: body, stream: "run:r_abc", actor: by, body });
      expect((await command("references")).ok).toBe(true);
      const adopted = (await app.head())!;
      await copy(src, standby);
      expect((await command("tombstones")).ok).toBe(true);
      await copy(src, peer);
      await quarantineOrphans({
        store: peer,
        dir: join(peerDir, "archive"),
        adopted,
        domain,
        blobRefs: runBlobReferences,
        pin: async () => {},
      });
    } finally {
      await src.close();
      await standby.close();
      await peer.close();
    }
    const cli = (...args: string[]) => runAsync(["coordinator", ...args], { cwd: root });
    const ok = async (...args: string[]) => {
      const result = await cli(...args);
      expect(result.code, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    expect(
      await ok(
        "promote",
        "--recover",
        "--confirm",
        "old_coordinator_stopped",
        "--allow-missing-blobs",
      ),
    ).toMatchObject({ how: "recovery" });
    expect((await cli("resume")).stderr).toContain("--confirm-orphans-checked");
    expect((await cli("resume", "--confirm-orphans-checked")).stderr).toContain(
      "review incomplete",
    );
    const pending = await ok("pending");
    expect(pending.effects).toHaveLength(3);
    expect(pending.missingBlobHolds[0].missing.sort()).toEqual([...hashes].sort());
    await ok("reconcile", "one", "--decision", "hold", "--note", "awaiting confirmation");
    await ok("reconcile", "two", "--decision", "delivered");
    const from = join(root, "repair"),
      staged = directoryBlobStore(from);
    for (const reason of reasons) await staged.put(reason, "text/plain");
    const first = join(from, hashes[0]!.replace(":", "-"));
    await writeFile(first, "wrong bytes");
    expect((await ok("repair-blobs", "--from", from)).missingBlobHolds[0].missing).toEqual([
      hashes[0],
    ]);
    await staged.put(reasons[0], "text/plain");
    expect((await ok("repair-blobs", "--from", from)).missingBlobHolds).toEqual([]);
    process.env.FACTORY_STATE_DIR = peerDir;
    await ok("orphans", "--export", "peer.json");
    process.env.FACTORY_STATE_DIR = state;
    const manifest = await readFile(join(root, "peer.json"), "utf8");
    await writeFile(join(root, "damaged.json"), manifest.replace("secret_detected", "manual"));
    expect((await cli("orphans", "--import", "damaged.json")).stderr).toContain("checksum");
    expect(await ok("orphans", "--import", "peer.json")).toMatchObject({ tombstones: 2 });
    expect(await ok("resume", "--review", "three=retry")).toMatchObject({ resumed: true });
    const db = await openSqlite(open, path);
    try {
      await db.transaction(async (tx) => {
        const ledger = blobLedger();
        for (const e of await tx.history()) foldBlobEvent(ledger, e);
        for (const [i, hash] of hashes.entries())
          expect(ledger.read(hash, { now: Date.now(), restricted: true })).toMatchObject({
            state: "tombstoned",
            tombstone: { reason: reasons[i] },
          });
        expect(JSON.parse((await tx.get("authority", "review:2:one"))!)).toMatchObject({
          note: "awaiting confirmation",
          decision: { action: "hold" },
        });
        expect(JSON.parse((await tx.get("authority", "effect-holds"))!)).toEqual(["one"]);
        expect(JSON.parse((await tx.get("authority", "reviewed"))!).reviewed.sort()).toEqual([
          "one",
          "three",
          "two",
        ]);
        expect((await verifyJournal(tx)).recovering).toBeFalsy();
      });
    } finally {
      await db.close();
    }
  }));

it("refuses both promotion commands on a filtered SQLite store", () =>
  installation(async (root) => {
    const path = join(root, "state", "replica.sqlite"),
      db = open(path);
    const filtered = filteredStore(db, "mini", "public");
    expect(
      db
        .prepare("SELECT value FROM sf_state WHERE bucket=? AND key=?")
        .all(["authority", "store-kind"]),
    ).toEqual([{ value: "filtered/v1" }]);
    filtered.close();
    for (const args of [[], ["--recover", "--confirm", "old_coordinator_stopped"]]) {
      const res = await runAsync(["coordinator", "promote", ...args], { cwd: root });
      expect(res.code).toBe(1);
      expect(res.stderr).toMatch(/version|schema/i);
    }
  }));

it("restarts a retired writer serving its sealed log with the successor already active in inventory", () =>
  installation(async (root, key) => {
    const store = await openSqlite(open, join(root, "state", "factory.sqlite")),
      blobs = memoryBlobStore();
    const target = { node: "new", key };
    let now = Date.now();
    const options = {
      store,
      node: "writer",
      blobs,
      approvals: approvalPolicies(),
      budget: budgetPolicy(),
      effectors: [],
      identity: { owner: by, agent: by },
      core: { identity: old },
    };
    try {
      const socketPath = join(root, "sync.sock");
      async function start() {
        const restarted = workflowEngine({ ...options, clock: () => now });
        await checkAuthority(restarted, old);
        const workers = createDispatcher({
          engine: restarted,
          resolveRepo: async () => {
            throw Error("unexpected resolution");
          },
        });
        return startServeWorkers({
          plan: { identity: old, socketPath },
          stateDir: root,
          engine: restarted,
          scheduler: { workers },
          store,
          blobs,
          owner: by,
          source: { sync: async () => 0, referencesBlob: async () => false },
          pools: [],
          modelProxyUrl: "http://127.0.0.1:9",
          heartbeatMs: 100,
          log: () => {},
          warn: () => {},
        });
      }
      const inv = process.env.FACTORY_OPERATOR_INVENTORY!;
      const book = JSON.parse(await readFile(inv, "utf8"));
      book.holders = ["test-forge"];
      book.candidates[0].transportKey = "unix:" + (process.getuid?.() ?? "owner");
      await writeFile(inv, JSON.stringify(book));
      const transport = unixTransport({ node: target.node });
      async function post(path: string, body: unknown) {
        const reply = await transport.request(
          { transport: "unix", socketPath },
          {
            method: "POST",
            path,
            body: Buffer.from(JSON.stringify(body)),
            headers: { "content-type": "application/json" },
          },
        );
        if (!reply.ok) throw Error(reply.error.message);
        return JSON.parse(Buffer.from(reply.value.body).toString());
      }
      let serving = await start();
      const standby = await openSqlite(open, ":memory:");
      const replica = engine(standby, target.node, domain, () => now, { role: "replica" });
      let final: CommitRef;
      try {
        let attempts = 0;
        const promoted = await handoffCoordinator({
          store: standby,
          target,
          inventory: inv,
          clock: () => now,
          pull: async () =>
            store.transaction(async (tx) => {
              const journal = await verifyJournal(tx);
              expect((await replica.follow(journal.authority)).ok).toBe(true);
              for await (const commit of orderedCommits(tx))
                expect((await replica.ingestCommit(commit, old.coordinator)).ok).toBe(true);
              return (await replica.head())!;
            }),
          inspect: async () => ({
            readiness: { ready: true, caughtUp: true, missingBlobs: 0 },
            holds: [],
          }),
          fenceHolders: async () => {
            throw Error("unexpected recovery fence");
          },
          sweepRetention: async () => {
            throw Error("unexpected recovery sweep");
          },
          post: async (req) => {
            const reply = await post(SYNC_ROUTES.handoff, req);
            attempts++;
            if (attempts <= 2) {
              expect(reply).toMatchObject({ ok: false, error: { code: "standby_not_ready" } });
              now += attempts === 1 ? book.maxCapabilityLifetimeMs - 1 : 1;
              reply.error.retryAfterMs = 1;
            } else expect(reply).toMatchObject({ ok: true, value: { epoch: 1 } });
            return reply;
          },
        });
        if (promoted.how !== "handoff") throw Error("expected handoff promotion");
        expect(attempts).toBe(3);
        final = promoted.adopted;
      } finally {
        await serving.close();
        await standby.close();
      }
      serving = await start();
      try {
        expect(
          await post(SYNC_ROUTES.hello, {
            protocol: 1,
            version: "test",
            roles: ["replica"],
            clock: now,
          }),
        ).toMatchObject({ value: { head: final, state: "retired" } });
      } finally {
        await serving.close();
      }
    } finally {
      await store.close();
    }
  }));

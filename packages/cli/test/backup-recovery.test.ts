import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventEnvelope, Sha256 } from "@agentrail/contracts";
import {
  type Domain,
  engine,
  type OperatorFence,
  orderedCommits,
  repairMissing,
  replayPrefix,
  verifyJournal,
} from "@agentrail/core";
import { type EventStore, openSqlite } from "@agentrail/store";
import { listOrphans, quarantineOrphans, standbyReadiness, standbySnapshot } from "@agentrail/sync";
import type { BlobStore } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { createBackup, restoreBackup } from "../src/backup.ts";
import {
  type OperatorInventory,
  promoteCoordinator,
  resumeCoordinator,
} from "../src/coordinator.ts";
import { installationKey } from "../src/coordinator-identity.ts";
import { runAsync } from "../src/main.ts";

const driver = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;
const owner = { kind: "user" as const, id: "test-owner" };
const old = { coordinator: "old", key: "test-key-old" };
const fence: OperatorFence = {
  operator: owner,
  confirmed: ["old_coordinator_stopped"],
  at: "2026-01-01T00:00:00Z",
};
const domain: Domain<string, Record<string, never>> = {
  accepts: () => true,
  projections: {},
  decide(c) {
    return [{ type: "test.added", typeVersion: 1, payload: c.body }];
  },
  intents(e) {
    return e.type === "test.added"
      ? {
          effects: [{ key: e.id, request: null }],
          timers: [
            { key: e.id, due: 0, event: { type: "test.fired", typeVersion: 1, payload: null } },
          ],
        }
      : {};
  },
};
const hash = (b: Uint8Array | string): Sha256 =>
  "sha256:" + createHash("sha256").update(b).digest("hex");
function memoryBlobs(): BlobStore {
  const data = new Map<Sha256, { content: Uint8Array; mediaType: string }>();
  return {
    async get(h) {
      return data.get(h) ?? null;
    },
    async put(b, mediaType) {
      const content = typeof b === "string" ? Buffer.from(b) : b;
      data.set(hash(content), { content, mediaType });
      return hash(content);
    },
  };
}
const references = (events: readonly EventEnvelope[]) =>
  events.filter((e) => e.type === "test.added").map((e) => String(e.payload));
async function fixture<T>(
  work: (
    dir: string,
    src: EventStore,
    app: ReturnType<typeof engine<string, Record<string, never>>>,
  ) => Promise<T>,
) {
  const dir = await mkdtemp(join(tmpdir(), "sf-p3-20-"));
  const src = await openSqlite(driver, join(dir, "old.sqlite"));
  try {
    const app = engine(src, "writer", domain, Date.now, { identity: old });
    await app.baseline();
    return await work(dir, src, app);
  } finally {
    await src.close();
    await rm(dir, { recursive: true, force: true });
  }
}
async function inventory(dir: string, key: string) {
  const path = join(dir, "inventory.json");
  const i: OperatorInventory = {
    version: 1,
    revision: 1,
    maxCapabilityLifetimeMs: 100,
    epochs: [{ epoch: 1, key: old.key, writer: "writer", status: "active" }],
    holders: ["forge"],
    candidates: [{ node: "new", key, address: { transport: "unix", socketPath: "test.sock" } }],
  };
  await writeFile(path, JSON.stringify(i));
  return path;
}
const command = (key: string, body: string) => ({
  key,
  body,
  actor: { kind: "user" as const, id: "test-owner" },
  stream: "run:abc",
});

it("publishes a verified snapshot, rejects damaged bytes and a newer inventory, restores only recovering", () =>
  fixture(async (dir, store, app) => {
    const source = memoryBlobs();
    const blob = await source.put("test content", "text/plain");
    await app.handle(command("first", blob));
    const bundle = join(dir, "backup");
    const m = await createBackup({
      dest: bundle,
      backend: "sqlite",
      open: driver,
      store,
      blobs: source,
      references,
      withPins: (work) => work(),
    });
    expect(m.blobs).toEqual([{ hash: blob, sizeBytes: 12 }]);
    const into = join(dir, "new");
    const installationDir = join(dir, "installation");
    const installation = installationKey({ dir: installationDir });
    if (!installation.ok) throw new Error(installation.error);
    const book = await inventory(dir, installation.value.key);
    const options = {
      bundle,
      into,
      open: driver,
      domain,
      references,
      blobs: memoryBlobs,
      node: "new",
      inventory: book,
      installationDir,
      fence,
      sweepRetention: async () => {},
      fenceHolders: async () => ({ isolated: true, required: [], closed: ["forge"] }),
    };
    for (const name of ["manifest.json", "journal.sqlite", "blobs/" + blob.slice(7)]) {
      const path = join(bundle, name);
      const good = await readFile(path);
      await writeFile(path, "damaged");
      await expect(restoreBackup(options)).rejects.toThrow("digest");
      await writeFile(path, good);
    }
    const initial = await readFile(book, "utf8");
    const altered = JSON.parse(initial);
    altered.epochs.push({ epoch: 2, key: "test-other", writer: "lost", status: "active" });
    await writeFile(book, JSON.stringify(altered));
    await expect(restoreBackup(options)).rejects.toThrow("newer epoch");
    await writeFile(book, initial);
    const authority = await restoreBackup(options);
    expect(authority).toMatchObject({ how: "recovery", epoch: 2, adopted: m.tip });
    expect(await restoreBackup(options)).toEqual(authority);
    const restored = await openSqlite(driver, join(into, "factory.sqlite"));
    try {
      const core = engine(restored, "workflow", domain, Date.now, {
        identity: { coordinator: "new", key: installation.value.key },
      });
      expect((await core.authority()).state).toBe("recovering");
      expect(await core.dispatch(async () => null)).toMatchObject({ refused: "not-authority" });
      expect((await restored.transaction(verifyJournal)).tip).toMatchObject({
        writer: authority.writer,
        seq: 1,
      });
      expect(hash("test content")).toBe(blob);
    } finally {
      await restored.close();
    }
  }));

const url = process.env.SF_TEST_POSTGRES_URL;
if (url)
  it(
    "publishes a PostgreSQL logical snapshot into a fresh recovering schema",
    () =>
      fixture(async (dir) => {
        const { restoreSchema, discardUnpublishedSchema } = await import("@agentrail/store");
        const schema = "sf_restore_" + randomUUID().replaceAll("-", "");
        const config = { connectionString: url };
        const db = await restoreSchema(config, schema, true);
        let targetSchema: string | undefined;
        try {
          const core = engine(db, "writer", domain, Date.now, { identity: old });
          await core.baseline();
          const blobs = memoryBlobs();
          await core.handle(command("first", await blobs.put("test bytes", "text/plain")));
          const bundle = join(dir, "pg-bundle");
          await createBackup({
            dest: bundle,
            backend: "postgres",
            store: db,
            blobs,
            open: driver,
            references,
            withPins: (f) => f(),
          });
          const install = join(dir, "pg-install");
          const key = installationKey({ dir: install });
          if (!key.ok) throw new Error(key.error);
          const into = join(dir, "pg-restored");
          const a = await restoreBackup({
            into,
            bundle,
            domain,
            postgres: config,
            open: driver,
            blobs: memoryBlobs,
            references,
            installationDir: install,
            node: "new",
            inventory: await inventory(dir, key.value.key),
            fence,
            sweepRetention: async () => {},
            fenceHolders: async () => ({ isolated: true, required: [], closed: ["forge"] }),
          });
          targetSchema = await readFile(join(into, "postgres-schema"), "utf8");
          const staged = await restoreSchema(config, targetSchema);
          try {
            expect((await staged.transaction(verifyJournal)).authority).toEqual(a);
          } finally {
            await staged.close();
          }
        } finally {
          await db.close();
          await discardUnpublishedSchema(config, schema);
          if (targetSchema) await discardUnpublishedSchema(config, targetSchema);
        }
      }),
    30000,
  );

it("quarantines queue and receipt changes and re-emits a lost tombstone before resume", () =>
  fixture(async (dir, src, app) => {
    const adopted = (await app.head())!,
      blob = hash("test-evidence");
    await app.handle(command("tail", blob));
    const old = engine(
      src,
      "writer",
      {
        ...domain,
        decide() {
          return [
            {
              type: "artifact.tombstoned",
              typeVersion: 1,
              payload: { hash: blob, reason: "manual" },
            },
          ];
        },
      },
      Date.now,
      { identity: { coordinator: "old", key: "test-key-old" } },
    );
    await old.handle(command("delete", ""));
    const file = join(dir, "replica.sqlite"),
      rep = await openSqlite(driver, file);
    const target = { node: "new", key: "test-recover" };
    try {
      await src.transaction(async (tx) => {
        const { authority } = await verifyJournal(tx);
        await rep.transaction((t) =>
          replayPrefix(t, domain, authority, orderedCommits(tx), Date.now()),
        );
      });
      const o = {
        store: rep,
        domain,
        dir: join(dir, "orphans"),
        adopted,
        blobRefs: (e: { type: string }) => (e.type === "test.added" ? [blob] : []),
        pin: async (hashes: readonly string[]) => {
          expect(hashes).toContain(blob);
        },
      };
      await expect(
        quarantineOrphans({ ...o, adopted: { ...adopted, chain: hash("wrong") } }),
      ).rejects.toThrow("fork");
      const archive = await quarantineOrphans(o);
      expect(archive.exported).toBe(2);
      expect(archive.tombstones.length).toBe(1);
      const tail = (await readFile(archive.path, "utf8"))
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s));
      expect(tail[0].receipts[0].key).toBe("tail");
      expect(tail[0].queue.length).toBe(2);
      expect(await rep.transaction((t) => t.pending!())).toEqual([]);
      expect(await rep.transaction((t) => t.get("receipt", "tail"))).toBeUndefined();
    } finally {
      await rep.close();
    }
    const reopened = await openSqlite(driver, file);
    try {
      expect((await listOrphans(reopened))[0]?.tombstones[0]?.type).toBe("artifact.tombstoned");
      await promoteCoordinator({
        store: reopened,
        target,
        inventory: await inventory(dir, target.key),
        fence,
        inspect: async () => ({
          holds: [],
          readiness: { ready: false, caughtUp: false, missingBlobs: 0 },
        }),
        sweepRetention: async () => {},
        fenceHolders: async () => ({ required: [], isolated: true, closed: ["forge"] }),
      });
      await expect(resumeCoordinator(reopened, target, owner, [])).rejects.toThrow("tombstones");
      const core = engine(reopened, "workflow", domain, Date.now, {
        identity: { coordinator: target.node, key: target.key },
      });
      await core.reconcileTombstones([{ stream: "run:abc", hash: blob, reason: "manual" }]);
      await resumeCoordinator(reopened, target, owner, []);
      expect((await core.history()).map((e) => e.type)).toEqual(["artifact.tombstoned"]);
    } finally {
      await reopened.close();
    }
  }));
it("attributes a shared execution-held hash to every affected run through a restart", () =>
  fixture(async (dir, src, app) => {
    const h = hash("held");
    await app.handle(command("a", h));
    const rep = await openSqlite(driver, join(dir, "copy"));
    try {
      await src.transaction(async (tx) => {
        const { authority } = await verifyJournal(tx);
        await rep.transaction((t) =>
          replayPrefix(t, domain, authority, orderedCommits(tx), Date.now()),
        );
      });
      for (let n = 0; n < 2; n++) {
        const s = await rep.transaction((t) =>
          standbySnapshot(t, () => [h], new Map([[h, ["xyz"]]])),
        );
        const r = await standbyReadiness(
          s.refs,
          { ...memoryBlobs(), pin: async () => ({ missing: [h], fetched: 0 }) },
          true,
          true,
        );
        expect(r.readiness).toMatchObject({ ready: false, caughtUp: true, missingBlobs: 1 });
        expect(r.holds).toEqual([
          { runId: "abc", missing: [h] },
          { runId: "xyz", missing: [h] },
        ]);
      }
    } finally {
      await rep.close();
    }
  }));

it("requires the independent fence and preserves run holds after resume and restart", () =>
  fixture(async (dir, src, app) => {
    const missing = hash("test-missing");
    await app.handle(command("first", missing));
    const path = join(dir, "replica.sqlite");
    const target = { node: "new", key: "test-new" };
    const inv = await inventory(dir, target.key);
    const replica = await openSqlite(driver, path);
    try {
      await src.transaction(async (tx) => {
        const p = await verifyJournal(tx);
        await replica.transaction((t) =>
          replayPrefix(t, domain, p.authority, orderedCommits(tx), Date.now()),
        );
      });
      const o = {
        store: replica,
        inventory: inv,
        target,
        fence,
        inspect: async () => ({
          readiness: { ready: false, caughtUp: false, missingBlobs: 1 },
          holds: [{ runId: "abc", missing: [missing] }],
        }),
        sweepRetention: async () => {},
        fenceHolders: async () => ({
          isolated: true,
          required: ["forge_key_rotated" as const],
          closed: ["forge"],
        }),
      };
      await expect(promoteCoordinator(o)).rejects.toThrow("fence incomplete");
      o.fence = { ...fence, confirmed: ["old_coordinator_stopped", "forge_key_rotated"] };
      await expect(promoteCoordinator(o)).rejects.toThrow("standby_not_ready");
      expect(await promoteCoordinator({ ...o, allowMissingBlobs: true })).toMatchObject({
        epoch: 2,
        how: "recovery",
      });
      await expect(resumeCoordinator(replica, target, owner, [])).rejects.toThrow(
        "review incomplete",
      );
      await resumeCoordinator(replica, target, owner, ["writer:1"]);
    } finally {
      await replica.close();
    }
    const reopened = await openSqlite(driver, path);
    try {
      const app = engine(reopened, "workflow", domain, Date.now, {
        identity: { coordinator: target.node, key: target.key },
      });
      expect((await app.authority()).state).toBe("coordinator");
      expect((await app.leases.claim("run:abc/b1", "test-worker", 1000)).ok).toBe(false);
      expect(await app.fireTimer()).toBe(false);
      expect(await app.dispatch(async () => null)).toEqual({ status: "idle" });
      expect(await reopened.transaction((t) => repairMissing(t, async () => false))).toHaveLength(
        1,
      );
      await reopened.transaction((t) => repairMissing(t, async () => true));
      expect(await app.fireTimer()).toBe(true);
    } finally {
      await reopened.close();
    }
  }));

it("burns only the explicitly fenced missing epoch and rejects a filtered replica", () =>
  fixture(async (dir, store) => {
    const replica = await openSqlite(driver, join(dir, "copy.sqlite"));
    try {
      await store.transaction(async (tx) => {
        const { authority } = await verifyJournal(tx);
        await replica.transaction((t) =>
          replayPrefix(t, domain, authority, orderedCommits(tx), Date.now()),
        );
      });
      const target = { node: "new", key: "test-new" };
      const path = await inventory(dir, target.key);
      const { updateInventory } = await import("../src/coordinator.ts");
      await updateInventory(path, 1, (i) => {
        i.epochs[0]!.status = "retired";
        i.epochs.push({ epoch: 2, key: "test-lost", writer: "lost", status: "active" });
      });
      await expect(updateInventory(path, 1, () => {})).rejects.toThrow("revision conflict");
      const o = {
        store: replica,
        target,
        inventory: path,
        fence,
        inspect: async () => ({
          readiness: { ready: false, caughtUp: false, missingBlobs: 0 },
          holds: [],
        }),
        sweepRetention: async () => {},
        fenceHolders: async () => ({ isolated: true, required: [], closed: ["forge"] }),
      };
      await expect(promoteCoordinator(o)).rejects.toThrow("newer epoch");
      await replica.transaction((t) => t.put("authority", "store-kind", "filtered/v1"));
      const burn = { ...o, fence: { ...fence, burnedEpochs: [2] } };
      await expect(promoteCoordinator(burn)).rejects.toThrow("filtered");
      await replica.transaction((t) => t.put("authority", "store-kind", "full/v1"));
      expect(await promoteCoordinator(burn)).toMatchObject({
        epoch: 3,
        how: "recovery",
        fencedBy: { burnedEpochs: [2] },
      });
    } finally {
      await replica.close();
    }
  }));

it("captures the coordinator's SQLite journal through the public factory backup command", async () => {
  const root = await mkdtemp(join(tmpdir(), "sf-p3-27-backup-"));
  try {
    const dir = join(root, ".factory-local");
    await mkdir(dir, { mode: 0o700 });
    const db = await openSqlite(driver, join(dir, "factory.sqlite"));
    try {
      await engine(db, "writer", domain, Date.now, { identity: old }).baseline();
    } finally {
      await db.close();
    }
    const result = await runAsync(["backup", "snapshot"], { cwd: root });
    expect(result.code, result.stderr).toBe(0);
    const manifest = JSON.parse(await readFile(join(root, "snapshot", "manifest.json"), "utf8"));
    expect(manifest.authority).toMatchObject({
      coordinator: old.coordinator,
      key: old.key,
      epoch: 1,
    });
    const orphans = await runAsync(["coordinator", "orphans"], { cwd: root });
    expect(orphans.code, orphans.stderr).toBe(0);
    expect(JSON.parse(orphans.stdout)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

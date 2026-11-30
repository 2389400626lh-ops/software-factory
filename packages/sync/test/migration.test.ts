import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostedBlobStore } from "@agentrail/blobs";
import {
  canonical,
  type Domain,
  engine,
  type LogCommit,
  orderedCommits,
  storedRole,
  verifyJournal,
} from "@agentrail/core";
import {
  type EventStore,
  openSqlite,
  provisionHostedTeam,
  TenantScopedStore,
} from "@agentrail/store";
import { hashBytes, referenceLedger } from "@agentrail/workflow";
import pg from "pg";
import { expect, it } from "vitest";
import {
  exportMigration,
  importedRow,
  importMigration,
  type MigrationDestination,
  migrationIdentity,
  verifyImportReport,
} from "../src/migration.ts";
import { memoryBlobs, sqliteOpen } from "./support.ts";

const installation = migrationIdentity("ab".repeat(32));
const target = { node: "hosted", key: installation.key },
  local = { node: "solo", key: "test-source" };
const at = Date.UTC(2026, 0, 1),
  later = at + 2 * 86400000;
const config = hashBytes("config"),
  live = hashBytes("live"),
  held = hashBytes("held");
const domain: Domain<string, Record<string, never>> = {
  projections: {},
  accepts: () => true,
  decide: () => [
    {
      type: "run.created",
      typeVersion: 1,
      payload: { configDigest: config, retention: { maxAgeDays: { restricted_artifacts: 1 } } },
    },
    {
      type: "artifact.recorded",
      typeVersion: 1,
      payload: {
        manifest: { hash: live, derivedFrom: [], type: "text", sensitivity: "restricted" },
      },
    },
    {
      type: "artifact.recorded",
      typeVersion: 1,
      payload: { manifest: { hash: held, derivedFrom: [], type: "text", sensitivity: "normal" } },
    },
    { type: "stage.submitted", typeVersion: 1, payload: { artifacts: [{ hash: held }] } },
    { type: "artifact.tombstoned", typeVersion: 1, payload: { hash: held, reason: "manual" } },
  ],
  intents: (e) =>
    e.type === "run.created"
      ? {
          effects: [
            { key: "mail", request: "pending" },
            { key: "next", request: "pending" },
          ],
        }
      : {},
};
type Destination = MigrationDestination<string, Record<string, never>>;
async function fixture<T>(
  work: (ctx: {
    root: string;
    source: EventStore;
    dest: EventStore;
    opts: Destination;
    publish: () => ReturnType<typeof exportMigration>;
  }) => Promise<T>,
) {
  const root = await mkdtemp(join(tmpdir(), "sf-p3-35-"));
  const source = await openSqlite(sqliteOpen, join(root, "source.sqlite")),
    dest = await openSqlite(sqliteOpen, ":memory:");
  try {
    const blobs = memoryBlobs().store;
    for (const b of ["config", "live", "held"]) await blobs.put(b, "text/plain");
    const core = engine(source, local.node, domain, () => at);
    const cmd = {
      key: "test-command",
      stream: "run:example",
      actor: { kind: "user" as const, id: "owner" },
      body: "seed",
    };
    expect((await core.handle(cmd)).ok).toBe(true);
    expect((await core.dispatch(async () => null)).status).toBe("recorded");
    const dir = join(root, "bundle");
    const opts: Destination = {
      domain,
      installation,
      node: target.node,
      dir,
      stagingParent: root,
      manifestDigest: "",
      clock: () => later,
      claim: async () => {},
      storage: { store: dest, target: "peer", blobs: memoryBlobs().store },
    };
    const publish = async () => {
      const m = await exportMigration({
        store: source,
        blobs,
        dir,
        sourceTeam: "team",
        local,
        target,
        clock: () => at,
        withPins: (f) => f(),
        drain: async () => ({ revoked: true, inFlight: [] }),
      });
      opts.manifestDigest = hashBytes(canonical(m));
      return m;
    };
    return await work({ root, source, dest, opts, publish });
  } finally {
    await source.close();
    await dest.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function roundTrip(hosted?: { storage: Destination["storage"]; bound: EventStore }) {
  await fixture(async ({ source, dest, opts, publish }) => {
    const m = await publish();
    expect(m.counts).toEqual({
      commits: 5,
      events: 6,
      receipts: 1,
      queueRows: 2,
      blobs: 3,
      tombstones: 1,
    });
    const restarted = engine(source, "solo", domain, Date.now, {
      identity: { key: local.key, coordinator: local.node },
    });
    expect((await restarted.authority()).state).toBe("retired");
    expect(
      (
        await restarted.handle({
          key: "new",
          stream: "run:r",
          actor: { kind: "user", id: "owner" },
          body: "later",
        })
      ).ok,
    ).toBe(false);
    if (hosted) opts.storage = hosted.storage;
    const report = await importMigration(opts);
    expect(verifyImportReport(report, m.targetInstallationKey)).toBe(true);
    expect(verifyImportReport({ ...report, destinationEpoch: 42 }, m.targetInstallationKey)).toBe(
      false,
    );
    const { publicKey: _publicKey, signature: _signature, ...body } = report;
    const impostor = migrationIdentity("ef".repeat(32));
    expect(verifyImportReport(impostor.sign(body), m.targetInstallationKey)).toBe(false);
    expect(
      verifyImportReport(
        impostor.sign({ ...body, targetInstallationKey: impostor.key }),
        m.targetInstallationKey,
      ),
    ).toBe(false);
    expect(report.restored).toEqual(m.contents);
    expect(report.destinationEpoch).toBe(2);
    expect(await importMigration(opts)).toEqual(report);
    const second = await openSqlite(sqliteOpen, ":memory:");
    try {
      await expect(
        importMigration({
          ...opts,
          installation: migrationIdentity("cd".repeat(32)),
          storage: { store: second, target: "other", blobs: memoryBlobs().store },
        }),
      ).rejects.toThrow("installation mismatch");
      expect(await second.transaction(storedRole)).toBeUndefined();
    } finally {
      await second.close();
    }
    const stored = await (hosted?.bound ?? dest).transaction(async (tx) => {
      const commits: LogCommit[] = [];
      for await (const c of orderedCommits(tx)) commits.push(c);
      const ledger = await referenceLedger(tx, { readOnly: true });
      expect(ledger.read(live, { restricted: true, now: later }).state).toBe("tombstoned");
      expect(ledger.read(held, { restricted: true, now: later }).state).toBe("tombstoned");
      expect(
        JSON.parse((await tx.get("checkpoint", "migration/event/solo:1")) ?? "null"),
      ).toMatchObject({ imported: true });
      expect(
        JSON.parse((await tx.get("checkpoint", `migration/blob/${live}`)) ?? "null"),
      ).toMatchObject({
        imported: true,
        importedGeneration: m.sourceAuthority.epoch,
        cutoverAt: later,
      });
      expect(
        await importedRow(tx, "blob", live, { generation: m.sourceAuthority.epoch, at }),
      ).toMatchObject({ imported: true });
      expect(
        await importedRow(tx, "blob", live, { generation: m.sourceAuthority.epoch, at: later }),
      ).toBeUndefined();
      expect(
        await importedRow(tx, "blob", live, { generation: report.destinationEpoch, at }),
      ).toBeUndefined();
      expect(await importedRow(tx, "blob", live)).toBeUndefined();
      expect((await verifyJournal(tx)).authority).toMatchObject({ adopted: m.tip });
      return commits;
    });
    expect(stored[m.counts.commits]?.authority).toMatchObject({
      kind: "promote",
      authority: { how: "handoff", adopted: m.tip },
    });
    expect(
      stored
        .slice(0, m.counts.commits)
        .map((c) => canonical(c) + "\n")
        .join(""),
    ).toBe(await readFile(join(opts.dir, "commits.jsonl"), "utf8"));
    expect(await opts.storage.blobs.get(held)).toBeTruthy();
  });
}
it("preserves the retired journal, signs parity and sweeps before publishing a peer", () =>
  roundTrip());
it.skipIf(!process.env.SF_MIGRATION_APP_URL)(
  "replays under sf_app and uploads to the bound hosted blob prefix",
  async () => {
    const app = new pg.Pool({ connectionString: process.env.SF_MIGRATION_APP_URL }),
      provision = new pg.Pool({ connectionString: process.env.SF_MIGRATION_PROVISION_URL });
    try {
      const scope = { tenantId: randomUUID(), teamId: "import" };
      const store = await TenantScopedStore.open(app);
      await provisionHostedTeam(provision, scope);
      const data = new Map<string, { content: ArrayBuffer; mediaType: string }>();
      const blobs = createHostedBlobStore({
        ...scope,
        target: {
          endpoint: "http://127.0.0.1",
          bucket: "test-bucket",
          region: "us-east-1",
          authRef: "test",
          prefix: "private",
          encryption: { mode: "AES256" },
        },
        binding: {
          provider: "s3",
          credentials: async () => ({ accessKeyId: "test-access", secretAccessKey: "test-secret" }),
        },
        testLoopback: true,
        fetch: async (url, init) => {
          expect(url.pathname).toContain("/private/" + scope.tenantId + "/import/blobs/");
          if (init.method === "PUT") {
            data.set(url.href, {
              content: await new Response(init.body).arrayBuffer(),
              mediaType: new Headers(init.headers).get("content-type") ?? "",
            });
            return new Response();
          }
          const b = data.get(url.href);
          return b
            ? new Response(b.content, { headers: { "content-type": b.mediaType } })
            : new Response(null, { status: 404 });
        },
      });
      let inventories = 0;
      const scopedStore: Pick<TenantScopedStore, "transaction"> = {
        transaction: (scope, work) =>
          store.transaction(scope, (tx) =>
            work({
              ...tx,
              queueInventory: async () => {
                const rows = await tx.queueInventory();
                expect(rows.map((row) => row.done)).toEqual([0, 1]);
                expect(rows.every((row) => Number.isSafeInteger(row.ordinal))).toBe(true);
                inventories++;
                return rows;
              },
            }),
          ),
      };
      await roundTrip({
        storage: { scopedStore, target: scope, blobs },
        bound: store.bind(scope, verifyJournal),
      });
      expect(inventories).toBeGreaterThan(0);
      const reader = await app.connect();
      try {
        await reader.query("BEGIN");
        await reader.query(
          "SELECT set_config('app.tenant_id',$1,true),set_config('app.team_id',$2,true)",
          [scope.tenantId, scope.teamId],
        );
        expect(
          (await reader.query("SELECT done FROM hosted.sf_queue ORDER BY ordinal")).rows,
        ).toEqual([{ done: 0 }, { done: 1 }]);
        expect(
          (await reader.query("SELECT key FROM hosted.sf_state WHERE key='migration/staging/v1'"))
            .rows,
        ).toEqual([]);
        await reader.query("ROLLBACK");
      } finally {
        reader.release();
      }
    } finally {
      await app.end();
      await provision.end();
    }
  },
);
for (const state of ["filtered", "recovering", "replica", "orphan"])
  it("refuses " + state + " before retirement", async () =>
    fixture(async ({ source, root, publish }) => {
      await source.transaction(async (tx) => {
        const role = await storedRole(tx);
        if (state === "filtered") await tx.put("authority", "store-kind", "filtered/v1");
        if (state === "recovering")
          await tx.put("authority", "role", JSON.stringify({ ...role, lifecycle: { state } }));
        if (state === "replica")
          await tx.put("authority", "role", JSON.stringify({ role: "replica" }));
        if (state === "orphan")
          await tx.put(
            "orphan",
            "test",
            JSON.stringify({ tombstones: [{ typeVersion: 1, payload: { hash: live } }] }),
          );
      });
      await expect(publish()).rejects.toThrow();
      expect((await readdir(root)).some((x) => x.includes("migration") || x === "bundle")).toBe(
        false,
      );
    }),
  );
for (const file of ["manifest.json", "commits.jsonl", "blobs/" + live.slice(7)])
  it("rejects tampered " + file + " and discards staging", async () =>
    fixture(async ({ dest, opts, publish, root }) => {
      await publish();
      await writeFile(join(opts.dir, file), "tampered");
      await expect(importMigration(opts)).rejects.toThrow();
      expect(await dest.transaction(storedRole)).toBeUndefined();
      expect((await readdir(root)).some((x) => x.startsWith(".migration"))).toBe(false);
    }),
  );

it("rejects a broken chain even with matching manifest and file digests", async () =>
  fixture(async ({ opts, publish }) => {
    const m = await publish(),
      path = join(opts.dir, "commits.jsonl");
    const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
    const first = JSON.parse(lines[0] ?? "null");
    first.chain = hashBytes("broken");
    lines[0] = canonical(first);
    const data = lines.join("\n") + "\n";
    m.commitsSha256 = hashBytes(data);
    m.contents.commits.digest = m.commitsSha256;
    const raw = canonical(m);
    opts.manifestDigest = hashBytes(raw);
    await writeFile(path, data);
    await writeFile(join(opts.dir, "manifest.json"), raw);
    await writeFile(join(opts.dir, "manifest.sha256"), opts.manifestDigest);
    await expect(importMigration(opts)).rejects.toThrow("chain mismatch");
  }));
it("removes staged rows and new objects when publication fails after upload", async () =>
  fixture(async ({ dest, opts, publish, root }) => {
    const blobs = memoryBlobs(),
      originalPut = blobs.store.put;
    opts.storage = {
      store: dest,
      target: "peer",
      blobs: {
        ...blobs.store,
        put: async (b, type) => {
          const hash = await originalPut(b, type);
          if (blobs.held.size === 2) throw Error("test upload interrupted");
          return hash;
        },
      },
    };
    await publish();
    await expect(importMigration(opts)).rejects.toThrow("upload interrupted");
    expect(blobs.held.size).toBe(0);
    expect(await dest.transaction((tx) => tx.projectionRows())).toEqual([]);
    expect(await dest.transaction(storedRole)).toBeUndefined();
    expect((await readdir(root)).some((p) => p.startsWith(".migration"))).toBe(false);
  }));

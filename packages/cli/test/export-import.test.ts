import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { canonical, engine, storedRole, verifyJournal } from "@agentrail/core";
import { openSqlite, type SqliteOpen } from "@agentrail/store";
import { migrationIdentity } from "@agentrail/sync";
import { hashBytes } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { installationDir, installationKey } from "../src/coordinator-identity.ts";
import { parseExportArgs, resolveDefaultStorePath, runExport } from "../src/export.ts";
import { parseImportArgs, runImport } from "../src/import.ts";

import { runAsync } from "../src/main.ts";

const driver = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;
it("requires the exact installation, target node and an independent manifest digest", () => {
  expect(parseExportArgs(["bundle", "--target-node", "new"]).command).toBe("error");
  expect(
    parseExportArgs([
      "bundle",
      "--target-node",
      "new",
      "--target-key",
      "install:" + "a".repeat(64),
      "--allow-offline-recovery",
    ]).command,
  ).toBe("error");
  expect(parseImportArgs(["bundle", "--into", "empty"]).command).toBe("error");
});
it("uses the promoted SQLite path and publishes and retries one destination", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-p3-35-cli-"));
  try {
    const state = join(dir, "source"),
      into = join(dir, "peer");
    const srcEnv = { XDG_CONFIG_HOME: join(dir, "source-config"), FACTORY_STATE_DIR: state },
      env = { XDG_CONFIG_HOME: join(dir, "target-config") };
    await mkdir(state);
    expect(resolveDefaultStorePath(state)).toBe(join(state, "factory.sqlite"));
    const db = await openSqlite(driver, join(state, "replica.sqlite"));
    await engine(db, "solo", { projections: {}, accepts: () => true, decide: () => [] }).baseline();
    await db.close();
    expect(resolveDefaultStorePath(state)).toBe(join(state, "replica.sqlite"));
    const key = installationKey({ dir: installationDir(env) });
    if (!key.ok) throw Error(key.error);
    const committedKey = migrationIdentity((await readFile(key.value.file, "utf8")).trim()).key;
    const findings = await runAsync(["findings", "--state-dir", state, "--json"], {
      cwd: dir,
      openStore: (path, options) => {
        expect(path).toBe(join(state, "replica.sqlite"));
        return openSqlite(driver, path, options);
      },
    });
    expect(findings.code).toBe(0);
    const result = await runAsync(
      ["export", "bundle", "--target-node", "new", "--target-key", committedKey],
      { cwd: dir, env: srcEnv },
    );
    expect(result.stderr).toBe("");
    const digest = JSON.parse(result.stdout).manifestDigest;
    const imp = parseImportArgs(["bundle", "--into", into, "--digest", digest, "--node", "new"]);
    if (imp.command !== "import") throw Error("import parser");
    const first = await runAsync(
      ["import", "bundle", "--into", into, "--digest", digest, "--node", "new"],
      { cwd: dir, env },
    );
    expect(first.stderr).toBe("");
    expect(await runImport(imp.args, dir, driver, env)).toEqual(first);
    expect((await runImport({ ...imp.args, into: join(dir, "copy") }, dir, driver, env)).code).toBe(
      1,
    );
    expect(JSON.parse(await readFile(join(into, "coordinator.json"), "utf8")).node).toBe("new");
    const reopened = await openSqlite(driver, resolveDefaultStorePath(state));
    try {
      expect(await reopened.transaction(storedRole)).toMatchObject({
        lifecycle: { state: "retired" },
      });
    } finally {
      await reopened.close();
    }
    await writeFile(join(state, "factory.sqlite"), "");
    expect(resolveDefaultStorePath(state)).toBe(join(state, "factory.sqlite"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("requires holder isolation and a durable inventory CAS for offline recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "sf-p3-35-recovery-"));
  try {
    const state = join(root, "source"),
      inventory = join(root, "inventory.json"),
      evidence = join(root, "fence.json");
    const srcEnv = {
      XDG_CONFIG_HOME: join(root, "source-config"),
      FACTORY_STATE_DIR: state,
      FACTORY_OPERATOR_INVENTORY: inventory,
      FACTORY_FENCE_EVIDENCE: evidence,
    };
    const dstEnv = {
      XDG_CONFIG_HOME: join(root, "target-config"),
      FACTORY_OPERATOR_INVENTORY: inventory,
    };
    const source = installationKey({ dir: installationDir(srcEnv) }),
      target = installationKey({ dir: installationDir(dstEnv) });
    if (!source.ok || !target.ok) throw Error("identity");
    const committedKey = migrationIdentity((await readFile(target.value.file, "utf8")).trim()).key;
    await mkdir(state);
    const db = await openSqlite(driver, join(state, "factory.sqlite"));
    try {
      await engine(
        db,
        "writer",
        { projections: {}, accepts: () => true, decide: () => [] },
        Date.now,
        { identity: { coordinator: "old", key: source.value.key } },
      ).baseline();
    } finally {
      await db.close();
    }
    const initial = {
      version: 1,
      revision: 1,
      maxCapabilityLifetimeMs: 100,
      epochs: [{ epoch: 1, status: "active", writer: "writer", key: source.value.key }],
      candidates: [{ node: "new", key: committedKey }],
      holders: ["worker"],
    };
    await writeFile(inventory, JSON.stringify(initial));
    const args = parseExportArgs([
      "bundle",
      "--target-node",
      "new",
      "--target-key",
      committedKey,
      "--allow-offline-recovery",
      "--confirm",
      "old_coordinator_stopped",
    ]);
    if (args.command !== "export") throw Error("recovery parser");
    const proof = { revision: 1, coordinatorKey: source.value.key, isolated: true, holders: [] };
    await writeFile(evidence, JSON.stringify(proof));
    expect((await runExport(args.args, root, driver, srcEnv)).stderr).toContain(
      "incomplete operator fence",
    );
    expect(JSON.parse(await readFile(inventory, "utf8"))).toEqual(initial);
    const unfenced = await openSqlite(driver, join(state, "factory.sqlite"));
    try {
      expect(await unfenced.transaction(storedRole)).not.toHaveProperty("lifecycle");
    } finally {
      await unfenced.close();
    }
    await writeFile(
      evidence,
      JSON.stringify({
        ...proof,
        holders: [{ holder: "worker", revoked: true, bounded: false, isolatedAt: 0, rotate: [] }],
      }),
    );
    const result = await runExport(args.args, root, driver, srcEnv);
    expect(result.stderr).toBe("");
    const { manifestDigest, tip } = JSON.parse(result.stdout);
    const reopened = await openSqlite(driver, join(state, "factory.sqlite"));
    try {
      const restarted = engine(
        reopened,
        "writer",
        { projections: {}, accepts: () => true, decide: () => [] },
        Date.now,
        { identity: { coordinator: "old", key: source.value.key } },
      );
      expect((await restarted.authority()).state).toBe("retired");
      expect(
        (
          await restarted.handle({
            key: "test-split-brain",
            stream: "run:test",
            actor: { kind: "user", id: "owner" },
            body: null,
          })
        ).ok,
      ).toBe(false);
      expect((await reopened.transaction(verifyJournal)).tip).toEqual(tip);
    } finally {
      await reopened.close();
    }
    const second = await runExport(
      { dir: "second", targetNode: "new", targetKey: committedKey },
      root,
      driver,
      { XDG_CONFIG_HOME: srcEnv.XDG_CONFIG_HOME, FACTORY_STATE_DIR: state },
    );
    expect(second.stderr).toContain("fenced");
    expect(await readdir(root)).not.toContain("second");
    const reserved = JSON.parse(await readFile(inventory, "utf8"));
    expect(reserved.epochs[1]).toMatchObject({
      epoch: 2,
      key: committedKey,
      adopted: tip,
      migrationNode: "new",
    });
    const importArgs = { dir: "bundle", into: "destination", digest: manifestDigest, node: "new" };
    await writeFile(inventory, JSON.stringify(initial));
    expect((await runImport(importArgs, root, driver, dstEnv)).stderr).toContain("reservation");
    await writeFile(inventory, JSON.stringify(reserved));
    expect((await runImport(importArgs, root, driver, dstEnv)).stderr).toBe("");
    const dest = await openSqlite(driver, join(root, "destination", "factory.sqlite"));
    try {
      expect(await dest.transaction(storedRole)).toMatchObject({
        authority: { epoch: 2, how: "recovery" },
        lifecycle: { state: "recovering" },
      });
    } finally {
      await dest.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses unjournaled completed SQLite queue rows", async () => {
  const root = await mkdtemp(join(tmpdir(), "sf-p3-35-queue-"));
  try {
    const src = join(root, "source");
    await mkdir(src);
    const dbPath = join(src, "factory.sqlite");
    const db = await openSqlite(driver, dbPath);
    try {
      await engine(db, "solo", {
        projections: {},
        accepts: () => true,
        decide: () => [],
      }).baseline();
    } finally {
      await db.close();
    }
    const raw = driver(dbPath);
    try {
      raw
        .prepare("INSERT INTO sf_queue(kind,key,due,body,ordinal,done) VALUES (?,?,?,?,?,?)")
        .run(["timer", "test-extra", 0, "{}", 1, 2]);
    } finally {
      raw.close();
    }
    const result = await runExport(
      { dir: "bundle", targetNode: "new", targetKey: "install:" + "a".repeat(64) },
      root,
      driver,
      { XDG_CONFIG_HOME: join(root, "config"), FACTORY_STATE_DIR: src },
    );
    expect(result.stderr).toContain("materialized queue mismatch");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("preserves and reuses the already-signed promotion after a peer directory rename fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "sf-p3-35-restart-"));
  try {
    const source = join(root, "source"),
      dest = join(root, "target");
    await mkdir(source);
    const db = await openSqlite(driver, join(source, "factory.sqlite"));
    try {
      await engine(db, "solo", {
        projections: {},
        accepts: () => true,
        decide: () => [],
      }).baseline();
    } finally {
      await db.close();
    }
    const env = { XDG_CONFIG_HOME: join(root, "target-config") },
      key = installationKey({ dir: installationDir(env) });
    if (!key.ok) throw Error(key.error);
    const committedKey = migrationIdentity((await readFile(key.value.file, "utf8")).trim()).key;
    const result = await runExport(
      { dir: "bundle", targetNode: "next", targetKey: committedKey },
      root,
      driver,
      { XDG_CONFIG_HOME: join(root, "source-config"), FACTORY_STATE_DIR: source },
    );
    const digest = JSON.parse(result.stdout).manifestDigest;
    const args = { dir: "bundle", node: "next", digest, into: dest };
    const into = join(await realpath(root), "target");
    const stage = join(
      await realpath(root),
      `.migration-peer-${hashBytes(canonical([into, digest, key.value.key])).slice(7)}`,
    );
    const blocked: SqliteOpen = (path) => {
      const connection = driver(path);
      if (path !== join(stage, "factory.sqlite")) return connection;
      return {
        ...connection,
        close() {
          connection.close();
          mkdirSync(dest);
          writeFileSync(join(dest, "occupied"), "");
        },
      };
    };
    expect((await runImport(args, root, blocked, env)).stderr).toMatch(/EEXIST|ENOTEMPTY/);
    const staged = await openSqlite(driver, join(stage, "factory.sqlite"));
    let report: string | undefined;
    try {
      report = await staged.transaction((tx) => tx.get("authority", "migration/report/v1"));
      expect(report).toBeTruthy();
    } finally {
      await staged.close();
    }
    await rm(dest, { recursive: true });
    expect(await runImport(args, root, driver, env)).toEqual({
      code: 0,
      stdout: `${report}\n`,
      stderr: "",
    });
    expect(await readdir(root)).not.toContain(basename(stage));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reserves a peer handoff only after the appointed standby confirms the frozen checkpoint", async () => {
  const root = await mkdtemp(join(tmpdir(), "sf-p3-35-handoff-"));
  try {
    const state = join(root, "source"),
      inventory = join(root, "inventory.json"),
      ack = join(root, "acks.json");
    const env = {
      XDG_CONFIG_HOME: join(root, "source-config"),
      FACTORY_STATE_DIR: state,
      FACTORY_OPERATOR_INVENTORY: inventory,
      FACTORY_HANDOFF_ACKS: ack,
    };
    const targetEnv = {
      XDG_CONFIG_HOME: join(root, "target-config"),
      FACTORY_OPERATOR_INVENTORY: inventory,
    };
    const from = installationKey({ dir: installationDir(env) }),
      to = installationKey({ dir: installationDir(targetEnv) });
    if (!from.ok || !to.ok) throw Error("identity");
    const committedKey = migrationIdentity((await readFile(to.value.file, "utf8")).trim()).key;
    await mkdir(state);
    const db = await openSqlite(driver, join(state, "factory.sqlite"));
    try {
      await engine(
        db,
        "writer",
        { projections: {}, accepts: () => true, decide: () => [] },
        Date.now,
        { identity: { coordinator: "old", key: from.value.key } },
      ).baseline();
    } finally {
      await db.close();
    }
    const initial = {
      version: 1,
      revision: 1,
      maxCapabilityLifetimeMs: 100,
      epochs: [{ epoch: 1, status: "active", writer: "writer", key: from.value.key }],
      candidates: [{ node: "new", key: committedKey }],
      holders: ["test-worker"],
    };
    await writeFile(inventory, JSON.stringify(initial));
    const args = { dir: "bundle", targetNode: "new", targetKey: committedKey };
    expect((await runExport(args, root, driver, env)).code).toBe(1);
    const source = await openSqlite(driver, join(state, "factory.sqlite"));
    try {
      const ready = await source.transaction(async (tx) => ({
        operation: await tx.get("authority", "operation"),
        checkpoint: (await verifyJournal(tx)).tip,
      }));
      await writeFile(
        ack,
        JSON.stringify({
          ...ready,
          revision: 1,
          coordinatorKey: from.value.key,
          targetInstallationKey: committedKey,
          revoked: ["test-worker"],
        }),
      );
    } finally {
      await source.close();
    }
    const result = await runExport(args, root, driver, env);
    expect(result.stderr).toBe("");
    const digest = JSON.parse(result.stdout).manifestDigest;
    const reserved = JSON.parse(await readFile(inventory, "utf8"));
    expect(reserved.epochs[1]).toMatchObject({ epoch: 2, key: committedKey, migrationNode: "new" });
    expect(
      (await runImport({ dir: "bundle", into: "peer", digest }, root, driver, targetEnv)).stderr,
    ).toBe("");
    expect(JSON.parse(await readFile(inventory, "utf8"))).toEqual(reserved);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

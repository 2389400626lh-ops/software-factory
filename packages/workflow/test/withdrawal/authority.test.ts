import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AutonomyOperator, advanceGeneration } from "@agentrail/server";
import { openSqlite, type StoreTransaction } from "@agentrail/store";
import { expect, it } from "vitest";
import { memoryStore } from "../../src/memory-store.ts";
import {
  createModelWithdrawal,
  reconcileWithdrawals,
  withdrawalCatalog,
} from "../../src/withdrawal/index.ts";

const model = { providerId: "a", modelId: "v1" };
const alias = { ...model, modelId: "latest" };
const other = { ...model, providerId: "b" };
const scope = {
  kind: "workflow" as const,
  tenantId: "tenant-a",
  teamId: "team-a",
  workflow: "task",
};
const actor: AutonomyOperator = { ...scope, userId: "operator", roles: ["admin"] };
const cmd = { target: scope, model, expectedGeneration: 0, reason: "withdraw v1" };
const make = () =>
  createModelWithdrawal({
    advanceGeneration,
    resolve: withdrawalCatalog([{ ...model, aliases: ["latest"] }, other]),
  });

it("serializes the winning claim/start and the withdrawal in one writer cut", async () => {
  const db = memoryStore(),
    a = make();
  await db.transaction((tx) => a.admit(tx, "queued", scope, [alias]));
  await db.transaction((tx) => a.admit(tx, "unaffected", scope, [other]));
  const sequence: string[] = [];
  const [before, withdraw, after, start] = await Promise.all([
    db.transaction(async (tx) => {
      const ok = await a.allows(tx, "queued");
      if (ok) sequence.push("claim");
      return ok;
    }),
    db.transaction(async (tx) => {
      const result = await a.withdraw(tx, actor, cmd);
      sequence.push("withdraw");
      return result;
    }),
    db.transaction((tx) => a.allows(tx, "queued")),
    db.transaction((tx) => a.admit(tx, "retry", scope, [alias])),
  ]);
  expect([before, after, start.ok]).toEqual([true, false, false]);
  expect(sequence).toEqual(["claim", "withdraw"]);
  expect(withdraw).toMatchObject({ ok: true, generation: 1, runIds: ["queued"] });
  if (!withdraw.ok) throw Error("withdrawal refused");
  expect(
    JSON.parse((await db.transaction((tx) => tx.get("authority", withdraw.auditId))) ?? "null"),
  ).toMatchObject({ actor: "operator", reason: cmd.reason, target: scope, model });
  expect(await db.transaction((tx) => a.binding(tx, "queued", alias))).toBeUndefined();
  expect(await db.transaction((tx) => a.allows(tx, "unaffected", other))).toBe(true);
  expect((await db.transaction((tx) => a.admit(tx, "different", scope, [other]))).ok).toBe(true);
  expect(await db.transaction((tx) => a.binding(tx, "different", other))).toMatchObject({
    ...other,
    modelScopeSwitchGen: 0,
  });
  expect(
    (await db.transaction((tx) => a.admit(tx, "foreign", { ...scope, tenantId: "b" }, [alias]))).ok,
  ).toBe(true);
});

it("reopens SQLite mid-cancellation, acknowledges each run and rolls settlement back on failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-withdrawal-"));
  const { open } = process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node");
  const reopen = () => openSqlite(open, join(dir, "state.sqlite"));
  let db = await reopen(),
    a = make();
  async function settle(tx: StoreTransaction, id: string) {
    const n = Number((await tx.get("receipt", "budget:" + id)) ?? 0);
    await tx.put("receipt", "budget:" + id, String(n + 1));
  }
  try {
    for (const id of ["retry", "running"])
      await db.transaction((tx) => a.admit(tx, id, scope, [other, alias]));
    const withdrawal = await db.transaction((tx) => a.withdraw(tx, actor, cmd));
    if (!withdrawal.ok) throw Error("withdrawal refused");
    const delivery = await reconcileWithdrawals(
      a,
      db,
      async (id) => {
        if (id === "retry") throw Error("offline");
      },
      settle,
      withdrawal.runIds,
    );
    expect(delivery).toEqual([
      { ok: false, runId: "retry", error: "cancellation_pending" },
      { ok: true, runId: "running" },
    ]);
    await expect(
      db.transaction((tx) =>
        a.acknowledge(tx, "retry", async (t, id) => {
          await settle(t, id);
          throw Error("crash");
        }),
      ),
    ).rejects.toThrow("crash");
    await db.close();
    db = await reopen();
    a = make();
    expect(await db.transaction(a.pending)).toEqual(["retry"]);
    expect(await db.transaction((tx) => a.status(tx, "running"))).toMatchObject({
      state: "cancelled",
    });
    expect(
      await db.transaction((tx) => a.liftPolicy(tx, actor, { ...cmd, expectedGeneration: 1 })),
    ).toMatchObject({ ok: true, generation: 2 });
    expect(await db.transaction((tx) => a.allows(tx, "retry"))).toBe(false);
    const revoke = async () => {};
    await Promise.all([
      reconcileWithdrawals(a, db, revoke, settle),
      reconcileWithdrawals(a, db, revoke, settle),
    ]);
    for (const id of ["retry", "running"]) {
      expect(await db.transaction((tx) => tx.get("receipt", "budget:" + id))).toBe("1");
      expect((await db.transaction((tx) => a.admit(tx, id, scope, [alias]))).ok).toBe(false);
      expect(await db.transaction((tx) => a.status(tx, id))).toMatchObject({ state: "cancelled" });
      await expect(db.transaction((tx) => a.assertEffect(tx, { runId: id }))).rejects.toThrow(
        "fenced",
      );
    }
    expect((await db.transaction((tx) => a.admit(tx, "fresh", scope, [alias]))).ok).toBe(true);
    expect(await db.transaction((tx) => a.binding(tx, "fresh", alias))).toMatchObject({
      ...model,
      modelScopeSwitchGen: 2,
    });
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("requires a scoped authenticated admin and a fresh generation", async () => {
  const db = memoryStore(),
    a = make();
  for (const who of [undefined, { ...actor, roles: [] }, { ...actor, teamId: "other" }])
    expect((await db.transaction((tx) => a.withdraw(tx, who, cmd))).ok).toBe(false);
  expect((await db.transaction((tx) => a.withdraw(tx, actor, { ...cmd, reason: " " }))).ok).toBe(
    false,
  );
  const global = { ...cmd, target: { kind: "global" as const } };
  expect((await db.transaction((tx) => a.withdraw(tx, actor, global))).ok).toBe(false);
  expect(
    (await db.transaction((tx) => a.withdraw(tx, { ...actor, factoryOperator: true }, global))).ok,
  ).toBe(true);
  expect(
    (await db.transaction((tx) => a.admit(tx, "another", { ...scope, teamId: "b" }, [alias]))).ok,
  ).toBe(false);
  expect(
    (await db.transaction((tx) => a.liftPolicy(tx, { ...actor, factoryOperator: true }, global)))
      .ok,
  ).toBe(false);
});

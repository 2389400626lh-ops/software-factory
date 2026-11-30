import { hostedSchemaDdl } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import {
  appendMeterRow,
  METERING_SCHEMA_SQL,
  type MeterRow,
  type MeterWriteTransaction,
  storageMeterRow,
  validateMeterRow,
} from "../src/metering.ts";

const scope = {
  tenantId: "tenant",
  teamId: "team",
  orgId: "org",
  projectId: "shared-storage",
  at: "2026-11-01T00:00:00.000Z",
  sourceRef: "verified-put",
};
const byo = {
  ...scope,
  id: "allocation",
  kind: "compute_byo",
  computeOrigin: "byo_worker",
  accountRef: "account",
  provider: "worker",
  durationSeconds: "1.5",
} satisfies MeterRow;

describe("metering ledger", () => {
  it("rejects fee-bearing BYO writes and enforces pass-through", () => {
    expect(validateMeterRow(byo).ok).toBe(true);
    for (const extra of [{ platformFeeUsd: "0" }, { billedUsd: undefined }, { billedUsd: "1" }]) {
      expect(validateMeterRow({ ...byo, ...extra }).ok).toBe(false);
    }
    const hosted = {
      ...byo,
      kind: "compute_hosted",
      computeOrigin: "hosted",
      providerCostUsd: "2",
      platformFeeUsd: "0.1",
      billedUsd: "2.1",
    };
    expect(validateMeterRow(hosted).ok).toBe(true);
    expect(validateMeterRow({ ...hosted, platformFeeUsd: null }).ok).toBe(false);
    expect(validateMeterRow({ ...hosted, billedUsd: "2.2" }).ok).toBe(false);
  });

  it("deduplicates physical transitions and preserves imported billing identity without enqueueing", async () => {
    const facts = new Map<string, MeterRow>();
    const queue: string[] = [];
    const tx: MeterWriteTransaction = {
      async findFact(key) {
        return facts.get(key);
      },
      async insertFact(key, row) {
        const existing = facts.get(key);
        if (existing) return existing;
        facts.set(key, row);
      },
      async enqueue(key) {
        queue.push(key);
      },
    };
    const object = {
      ...scope,
      kind: "storage",
      bucketOrigin: "platform",
      provider: "storage-provider",
      accountRef: "storage-account",
      bucketRef: "bucket",
      objectSha256: "a".repeat(64),
      objectVersion: "generation-1",
      storageEvent: "created",
      deltaBytes: "100",
      billedUsd: "0",
    } as const;
    const row = storageMeterRow(object);
    expect(await appendMeterRow(tx, row)).toEqual({ ok: true, value: "appended" });
    expect(await appendMeterRow(tx, storageMeterRow({ ...object }))).toEqual({
      ok: true,
      value: "duplicate",
    });
    expect((await appendMeterRow(tx, { ...row, deltaBytes: "101" })).ok).toBe(false);
    expect(validateMeterRow({ ...row, bucketOrigin: "customer", billedUsd: "0.1" }).ok).toBe(false);
    expect(
      validateMeterRow(storageMeterRow({ ...object, bucketOrigin: "customer", billedUsd: "0" })).ok,
    ).toBe(true);
    const imported = {
      ...byo,
      imported: true,
      sourceBillingIdentity: { tenantId: "original", teamId: "team", id: byo.id },
    } as const;
    expect((await appendMeterRow(tx, imported)).ok).toBe(true);
    expect(
      (
        await appendMeterRow(tx, {
          ...scope,
          id: "billing-override",
          kind: "adjustment",
          provider: row.provider,
          accountRef: row.accountRef,
          product: "storage",
          corrects: row.id,
          upstreamAdjustmentId: "credit",
          reason: "credit",
          billedUsd: "-1",
          periodStart: scope.at,
          periodEnd: "2026-11-02T00:00:00.000Z",
        })
      ).ok,
    ).toBe(false);

    expect([...facts.values()]).toEqual([row, imported]);
    expect(queue).toHaveLength(1);
  });
});

it("keeps the standalone metering SQL aligned with the hosted schema", () => {
  expect(hostedSchemaDdl).toContain(METERING_SCHEMA_SQL.trim());
});

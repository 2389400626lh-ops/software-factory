import { openSqlite } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import {
  appendMeterRow,
  apportionAdjustment,
  createModelPriceCatalog,
  type MeterRow,
  type ModelPriceTable,
  type ModelProxyObservation,
  rateModelObservation,
  storageMeterRow,
  validateMeterRow,
} from "../src/metering.ts";
import { rateStorageByteTime, reconcilePeriod } from "../src/reconciliation.ts";

const start = "2026-11-01T00:00:00.000Z";
const end = "2026-11-02T00:00:00.000Z";
const period = { start, end };
const scope = {
  tenantId: "tenant",
  teamId: "team",
  orgId: "org",
  projectId: "project",
  at: start,
};
const observation = {
  ...scope,
  source: "model_proxy",
  provider: "provider",
  usageId: "usage-1",
  model: "large",
  credential: { keyOrigin: "platform", accountRef: "opaque-account" },
  inputTokens: 1_000_000,
  outputTokens: 2_000_000,
  cacheReadTokens: 1_000_000,
} satisfies ModelProxyObservation;
const price: ModelPriceTable = {
  version: "2026-11",
  prices: [
    {
      provider: "provider",
      model: "large",
      inputPerMillionUsd: "1",
      outputPerMillionUsd: "4",
      cacheReadPerMillionUsd: "0.1",
    },
  ],
};
const rated = rateModelObservation(observation, price);
if (!rated.ok || rated.value.status !== "rated") throw new Error("fixture must rate");
const model = rated.value.row;

describe("model metering and daily settlement", () => {
  it("pins immutable price versions and rejects reusing a version", () => {
    const source = { ...price, prices: price.prices.map((entry) => ({ ...entry })) };
    const catalog = createModelPriceCatalog([source]);
    if (!catalog.ok) throw new Error(catalog.error);
    const [entry] = source.prices;
    if (!entry) throw new Error("missing fixture");
    entry.inputPerMillionUsd = "10";
    expect(catalog.value.get(price.version)).toEqual(price);
    expect(createModelPriceCatalog([price, source]).ok).toBe(false);
    expect(rateStorageByteTime(1024n ** 3n * 3_600_000n, "0.03")).toBe("0.03");
  });

  it("rates only proxy observations with selected credential and a versioned token price", () => {
    expect(model).toMatchObject({
      providerCostUsd: "9.1",
      billedUsd: "9.1",
      priceTableVersion: "2026-11",
    });
    expect(rateModelObservation({ ...observation, source: "harness" }, price).ok).toBe(false);
    expect(rateModelObservation({ ...observation, source: "byo_worker" }, price).ok).toBe(false);
    expect(validateMeterRow({ ...model, source: "harness" }).ok).toBe(false);
    const byo = rateModelObservation(
      {
        ...observation,
        credential: { keyOrigin: "byo", accountRef: "customer-account" },
      },
      price,
    );
    expect(byo).toMatchObject({
      ok: true,
      value: { status: "rated", row: { keyOrigin: "byo", billedUsd: "0" } },
    });
    expect(validateMeterRow({ ...model, keyOrigin: "byo" }).ok).toBe(false);
    expect(rateModelObservation({ ...observation, model: "missing" }, price)).toMatchObject({
      ok: true,
      value: { status: "pending" },
    });
  });

  it("allocates an exact credit by largest remainder across scoped billed lines", () => {
    const sibling = { ...model, teamId: "sibling" };
    const request = {
      ...period,
      at: end,
      provider: model.provider,
      accountRef: model.accountRef,
      product: "model",
      id: "credit-1",
      reason: "credit",
      deltaUsd: "-0.000000000003",
    } as const;
    const candidates = [
      model,
      sibling,
      { ...model, id: "byo", keyOrigin: "byo", billedUsd: "0" } satisfies MeterRow,
    ];
    const result = apportionAdjustment(request, candidates);
    expect(result).toMatchObject({
      ok: true,
      value: [
        { teamId: "sibling", billedUsd: "-0.000000000002", corrects: model.id },
        { teamId: "team", billedUsd: "-0.000000000001", corrects: model.id },
      ],
    });
    expect(apportionAdjustment(request, [...candidates].reverse())).toEqual(result);
    expect(
      apportionAdjustment({ ...request, target: { ...model, id: "byo" } }, candidates).ok,
    ).toBe(false);
  });

  it("compares exact gross cost, credits, physical byte-time and invoiced storage", () => {
    const credit = {
      ...period,
      at: end,
      provider: model.provider,
      accountRef: model.accountRef,
      product: "model",
      id: "discount-1",
      reason: "discount",
      deltaUsd: "-0.1",
      target: model,
    } as const;
    const adjustment = apportionAdjustment(credit, [model]);
    if (!adjustment.ok) throw new Error(adjustment.error);
    const object = storageMeterRow({
      ...scope,
      kind: "storage",
      bucketOrigin: "platform",
      provider: "store",
      accountRef: "account",
      bucketRef: "bucket",
      objectSha256: "a".repeat(64),
      objectVersion: "v1",
      storageEvent: "created",
      deltaBytes: "100",
      billedUsd: "0",
    });
    const charge = storageMeterRow({
      ...scope,
      kind: "storage",
      bucketOrigin: "platform",
      provider: "store",
      accountRef: "account",
      bucketRef: "bucket",
      objectSha256: object.objectSha256,
      objectVersion: object.objectVersion,
      storageEvent: "period_charge",
      deltaBytes: "0",
      periodStart: start,
      periodEnd: end,
      byteMilliseconds: "8640000000",
      billedUsd: "0.03",
    });
    const inventory = [
      {
        ...object,
        billedUsd: "0.03",
        openingBytes: null,
        closingBytes: "100",
        byteMilliseconds: "8640000000",
      },
    ] as const;
    const statements = [
      {
        provider: model.provider,
        accountRef: model.accountRef,
        product: "model" as const,
        grossUsd: "9.1",
        settledUsd: "9",
        inputTokens: 1_000_000n,
        outputTokens: 2_000_000n,
        cacheReadTokens: 1_000_000n,
        cacheWriteTokens: 0n,
      },
    ] as const;
    const rows = [model, ...adjustment.value, object, charge];
    const result = reconcilePeriod({ period, rows, statements, adjustments: [credit], inventory });
    expect(result).toMatchObject({
      ok: true,
      differences: [],
      explainedAdjustmentsUsd: "-0.1",
      billedUsd: "9.03",
    });
    expect(
      reconcilePeriod({
        period,
        rows: [model, object, charge],
        statements,
        adjustments: [credit],
        inventory,
      }).ok,
    ).toBe(false);
    expect(
      reconcilePeriod({
        period,
        rows,
        statements,
        adjustments: [credit],
        inventory: [{ ...inventory[0], byteMilliseconds: "8640000001" }],
      }).ok,
    ).toBe(false);
    expect(
      reconcilePeriod({
        period,
        rows,
        statements: [{ ...statements[0], settledUsd: "9.000000000001" }],
        adjustments: [credit],
        inventory,
      }).ok,
    ).toBe(false);
  });
});

it("checks the migration checkpoint before enqueueing a replayed billing fact", async () => {
  const { open } = process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node");
  const store = await openSqlite(open, ":memory:");
  try {
    await store.transaction(async (tx) => {
      const facts: MeterRow[] = [],
        queued: string[] = [];
      const writer = {
        get: tx.get,
        findFact: async () => undefined,
        insertFact: async (_key: string, row: MeterRow) => {
          facts.push(row);
          return undefined;
        },
        enqueue: async (key: string) => {
          queued.push(key);
        },
      };
      // The queue of engine effects and the meter outbox are separate tables.
      const origin = {
        kind: "event" as const,
        key: "old:1",
        destination: { tenantId: "destination", teamId: "new" },
      };
      await tx.put(
        "checkpoint",
        "migration/event/old:1",
        JSON.stringify({
          imported: true,
          sourceTeam: model.teamId,
          manifestDigest: "sha256:" + "a".repeat(64),
        }),
      );
      expect((await appendMeterRow(writer, model)).ok).toBe(false);
      expect(facts).toEqual([]);
      expect((await appendMeterRow(writer, model, origin)).ok).toBe(true);
      expect(facts[0]).toMatchObject({
        ...origin.destination,
        imported: true,
        sourceBillingIdentity: { tenantId: model.tenantId, teamId: model.teamId, id: model.id },
      });
      expect(queued).toEqual([]);
      expect(
        (
          await appendMeterRow(
            writer,
            { ...model, ...origin.destination },
            { ...origin, key: "new:1" },
          )
        ).ok,
      ).toBe(true);
      expect(queued).toHaveLength(1);
    });
  } finally {
    await store.close();
  }
});

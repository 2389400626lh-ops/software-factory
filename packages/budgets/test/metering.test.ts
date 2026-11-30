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

  it("caps a credit at the eligible charges and returns the excess for settlement", () => {
    const credit = {
      ...period,
      at: end,
      provider: model.provider,
      accountRef: model.accountRef,
      product: "model",
      id: "oversized-credit",
      reason: "credit",
      deltaUsd: "-10",
    } as const;
    const result = apportionAdjustment(credit, [model]);
    expect(result).toMatchObject({
      ok: true,
      value: [{ billedUsd: "-9.1", corrects: model.id }],
      unallocatedUsd: "0.9",
    });
    if (!result.ok) throw Error(result.error);
    const close = reconcilePeriod({
      period,
      rows: [model, ...result.value],
      statements: [
        {
          provider: model.provider,
          accountRef: model.accountRef,
          product: "model",
          grossUsd: "9.1",
          settledUsd: "0",
          inputTokens: 1_000_000n,
          outputTokens: 2_000_000n,
          cacheReadTokens: 1_000_000n,
          cacheWriteTokens: 0n,
        },
      ],
      adjustments: [credit],
      inventory: [],
    });
    expect(close).toMatchObject({ ok: false, billedUsd: "0", unallocatedAdjustmentsUsd: "0.9" });
  });

  it("reports BYO-key tokens without including them in provider statement matching", () => {
    const ratedByo = rateModelObservation(
      {
        ...observation,
        usageId: "customer-usage",
        credential: { ...observation.credential, keyOrigin: "byo" },
        cacheWriteTokens: 11,
      },
      {
        ...price,
        prices: price.prices.map((p) => ({ ...p, cacheWritePerMillionUsd: "0.1" })),
      },
    );
    if (!ratedByo.ok || ratedByo.value.status !== "rated") throw Error("Expected rated BYO model");
    const byo = ratedByo.value.row;
    const input = { period, adjustments: [], inventory: [] };
    expect(reconcilePeriod({ ...input, rows: [byo], statements: [] })).toMatchObject({
      ok: true,
      billedUsd: "0",
      byoModelTokens: {
        inputTokens: "1000000",
        outputTokens: "2000000",
        cacheReadTokens: "1000000",
        cacheWriteTokens: "11",
      },
    });
    expect(
      reconcilePeriod({
        ...input,
        rows: [model, byo],
        statements: [
          {
            provider: model.provider,
            accountRef: model.accountRef,
            product: "model",
            grossUsd: "9.1",
            settledUsd: "9.1",
            inputTokens: 1_000_000n,
            outputTokens: 2_000_000n,
            cacheReadTokens: 1_000_000n,
            cacheWriteTokens: 0n,
          },
        ],
      }),
    ).toMatchObject({ ok: true, billedUsd: "9.1" });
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
          manifestDigest: `sha256:${"a".repeat(64)}`,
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

it("excludes the imported blob generation and meters a new generation of the same content", async () => {
  const manifestDigest = `sha256:${"a".repeat(64)}`;
  const hash = "b".repeat(64);
  const facts: MeterRow[] = [];
  const queued: string[] = [];
  const provenance = { imported: true, sourceTeam: "old-team", manifestDigest };
  let marker: typeof provenance & { cutoverAt?: number; importedGeneration?: number } = provenance;
  const writer = {
    get: async (_bucket: string, key: string) =>
      key === `migration/blob/sha256:${hash}` ? JSON.stringify(marker) : undefined,
    findFact: async () => undefined,
    insertFact: async (_key: string, row: MeterRow) => {
      facts.push(row);
      return undefined;
    },
    enqueue: async (key: string) => {
      queued.push(key);
    },
  };
  const source = { kind: "blob", key: `sha256:${hash}`, destination: scope } as const;
  const charge = (objectVersion: string) =>
    storageMeterRow({
      ...scope,
      kind: "storage",
      bucketOrigin: "platform",
      provider: "store",
      accountRef: "account",
      bucketRef: "bucket",
      objectSha256: hash,
      objectVersion,
      storageEvent: "period_charge",
      deltaBytes: "0",
      byteMilliseconds: "10",
      periodStart: start,
      periodEnd: end,
      billedUsd: "0.03",
    });
  expect(
    (
      await appendMeterRow(writer, charge("old"), {
        ...source,
        blobGeneration: { objectVersion: "old", manifestDigest },
      })
    ).ok,
  ).toBe(true);
  expect(
    (
      await appendMeterRow(writer, charge("new"), {
        ...source,
        blobGeneration: { objectVersion: "old", manifestDigest },
      })
    ).ok,
  ).toBe(false);
  expect(
    (
      await appendMeterRow(writer, charge("new"), {
        ...source,
        blobGeneration: { objectVersion: "new" },
      })
    ).ok,
  ).toBe(true);
  const cutoverAt = Date.parse(start);
  const importedGeneration = 1;
  marker = { ...provenance, cutoverAt, importedGeneration };
  expect((await appendMeterRow(writer, charge("missing"), source)).ok).toBe(false);
  expect(
    (
      await appendMeterRow(writer, charge("wrong-manifest"), {
        ...source,
        blobGeneration: { objectVersion: "wrong-manifest", manifestDigest: hash },
      })
    ).ok,
  ).toBe(false);
  for (const [objectVersion, observation] of [
    ["historical", { generation: importedGeneration, at: cutoverAt - 1 }],
    ["at-cutover", { generation: importedGeneration, at: cutoverAt }],
    ["different-generation", { generation: importedGeneration + 1, at: cutoverAt - 1 }],
    ["period-start-at-cutover", undefined],
  ] as const) {
    expect(
      (
        await appendMeterRow(writer, charge(objectVersion), {
          ...source,
          blobGeneration: { objectVersion, manifestDigest, ...(observation && { observation }) },
        })
      ).ok,
    ).toBe(true);
  }
  expect(facts.map((fact) => fact.imported)).toEqual([
    true,
    undefined,
    true,
    undefined,
    undefined,
    undefined,
  ]);
  expect(queued).toHaveLength(4);
});

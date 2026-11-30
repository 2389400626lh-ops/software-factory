import {
  type AdjustmentMeterRow,
  appendMeterRow as appendLedgerMeterRow,
  isMeterDecimal,
  isMeterTimestamp,
  type MeterAttribution,
  type MeterIdentity,
  type MeterProduct,
  type MeterResult,
  type MeterRow,
  type MeterWriteTransaction,
  type ModelMeterRow,
  meterAdjustmentWeight,
  meterDecimal,
  meterDecimalUnits,
  meterFactId,
  meterKey,
  meterProduct,
  validateMeterRow,
} from "@agentrail/ledger";
import type { StoreTransaction, TeamScope } from "@agentrail/store";
import { importedBlobMarker, importedRow } from "@agentrail/sync";

export {
  computeMeterRow,
  METERING_SCHEMA_SQL,
  type MeterRow,
  type MeterWriteTransaction,
  meterKey,
  storageMeterRow,
  validateMeterRow,
} from "@agentrail/ledger";

type JournalMeterSource = {
  key: string;
  destination: TeamScope;
} & (
  | { kind: Exclude<Parameters<typeof importedRow>[1], "blob"> }
  | {
      kind: "blob";
      /** Trusted storage/cutover evidence for this physical generation. */
      blobGeneration?: {
        objectVersion: string;
        manifestDigest?: string;
        observation?: { generation: number; at: number };
      };
    }
);

/** For journal replay, look up the physical source row in the same team transaction
 * that inserts the metering fact and its outbox entry. Provider observations can
 * be appended directly. A migrated fact retains its original billing identity
 * even if it passes through another installation later. */
export async function appendMeterRow(
  tx: MeterWriteTransaction,
  candidate: unknown,
): ReturnType<typeof appendLedgerMeterRow>;
export async function appendMeterRow(
  tx: MeterWriteTransaction & Pick<StoreTransaction, "get">,
  candidate: unknown,
  source: JournalMeterSource,
): ReturnType<typeof appendLedgerMeterRow>;
export async function appendMeterRow(
  tx: MeterWriteTransaction | (MeterWriteTransaction & Pick<StoreTransaction, "get">),
  candidate: unknown,
  source?: JournalMeterSource,
): ReturnType<typeof appendLedgerMeterRow> {
  if (!source) {
    if ("get" in tx) return { ok: false, error: "Missing journal source for scoped metering" };
    return appendLedgerMeterRow(tx, candidate);
  }
  if (!("get" in tx)) throw new Error("journal metering requires a scoped transaction");
  const parsed = validateMeterRow(candidate);
  if (!parsed.ok) return parsed;
  const row = parsed.value;
  let imported: boolean;
  if (source.kind === "blob") {
    const marker = await importedBlobMarker(tx, source.key);
    const generation = source.blobGeneration;
    if (
      row.kind !== "storage" ||
      source.key !== `sha256:${row.objectSha256}` ||
      (generation && generation.objectVersion !== row.objectVersion) ||
      (marker && !generation) ||
      (generation?.manifestDigest !== undefined &&
        generation.manifestDigest !== marker?.manifestDigest)
    )
      return { ok: false, error: "Blob metering requires matching physical generation provenance" };
    // Storage period charges record the period start in row.at.
    const observation = generation?.observation;
    imported =
      generation?.manifestDigest !== undefined &&
      marker !== undefined &&
      (marker.cutoverAt === undefined ||
        (observation
          ? observation.generation === marker.importedGeneration &&
            observation.at < marker.cutoverAt
          : Date.parse(row.at) < marker.cutoverAt));
  } else {
    imported = (await importedRow(tx, source.kind, source.key)) !== undefined;
  }
  if (!imported) {
    if (row.tenantId !== source.destination.tenantId || row.teamId !== source.destination.teamId)
      return { ok: false, error: "Unmarked metering fact belongs to another scope" };
    return appendLedgerMeterRow(tx, row);
  }
  const { tenantId, teamId, id } = row;
  return appendLedgerMeterRow(tx, {
    ...row,
    ...source.destination,
    imported: true,
    sourceBillingIdentity: row.sourceBillingIdentity ?? { tenantId, teamId, id },
  });
}

export type ModelProxyObservation = MeterAttribution &
  Readonly<{
    source: "model_proxy";
    provider: string;
    usageId: string;
    model: string;
    /** Selected credential metadata from the proxy. Never put the key itself here. */
    credential: Readonly<{ keyOrigin: "platform" | "byo"; accountRef: string }>;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  }>;
type Price = Readonly<{
  provider: string;
  model: string;
  inputPerMillionUsd: string;
  outputPerMillionUsd: string;
  cacheReadPerMillionUsd?: string;
  cacheWritePerMillionUsd?: string;
}>;
export type ModelPriceTable = Readonly<{ version: string; prices: readonly Price[] }>;

function validPrice(price: Price): boolean {
  const isRate = (rate: unknown) => isMeterDecimal(rate) && !rate.startsWith("-");
  return (
    Boolean(price.provider.trim() && price.model.trim()) &&
    isRate(price.inputPerMillionUsd) &&
    isRate(price.outputPerMillionUsd) &&
    (price.cacheReadPerMillionUsd === undefined || isRate(price.cacheReadPerMillionUsd)) &&
    (price.cacheWritePerMillionUsd === undefined || isRate(price.cacheWritePerMillionUsd))
  );
}

export function createModelPriceCatalog(tables: readonly ModelPriceTable[]): MeterResult<{
  get(version: string): ModelPriceTable | undefined;
}> {
  const versions = new Map<string, ModelPriceTable>();
  for (const { version, prices } of tables) {
    const models = new Set(prices.map(({ provider, model }) => JSON.stringify([provider, model])));
    if (
      !version.trim() ||
      versions.has(version) ||
      models.size !== prices.length ||
      !prices.every(validPrice)
    ) {
      return { ok: false, error: "Invalid or duplicate model price version" };
    }
    versions.set(
      version,
      Object.freeze({
        version,
        prices: Object.freeze(prices.map((price) => Object.freeze({ ...price }))),
      }),
    );
  }
  return { ok: true, value: { get: (version) => versions.get(version) } };
}

type ModelRating =
  | { status: "rated"; row: ModelMeterRow }
  | { status: "pending"; priceTableVersion: string; id: string };

/** Call only in the proxy, after resolving the selected credential and provider usage. */
export function rateModelObservation(
  input: unknown,
  table: ModelPriceTable,
): MeterResult<ModelRating> {
  const observation = input as Partial<ModelProxyObservation> | null;
  if (
    observation?.source !== "model_proxy" ||
    typeof observation.usageId !== "string" ||
    !observation.usageId.trim()
  ) {
    return { ok: false, error: "Billing requires a platform model proxy observation" };
  }
  const {
    tenantId,
    teamId,
    orgId,
    projectId,
    at,
    provider,
    usageId,
    model,
    credential,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
  } = observation;
  const id = meterFactId("model", [provider ?? "", credential?.accountRef ?? "", usageId]);
  const draft = validateMeterRow({
    tenantId,
    teamId,
    orgId,
    projectId,
    at,
    provider,
    model,
    id,
    sourceRef: usageId,
    kind: "model",
    source: "model_proxy",
    accountRef: credential?.accountRef,
    keyOrigin: credential?.keyOrigin,
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined && { cacheReadTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
    priceTableVersion: table.version,
    providerCostUsd: "0",
    billedUsd: "0",
  });
  if (!draft.ok) return draft;
  if (draft.value.kind !== "model") throw new Error("Expected validated model observation");
  const row = draft.value;
  const prices = table.prices.filter(
    (price) => price.provider === row.provider && price.model === row.model,
  );
  if (prices.length > 1 || (prices[0] && !validPrice(prices[0]))) {
    return { ok: false, error: "Invalid or ambiguous model pricing" };
  }
  const price = prices[0];
  const reads = row.cacheReadTokens ?? 0;
  const writes = row.cacheWriteTokens ?? 0;
  if (
    !price ||
    (reads && price.cacheReadPerMillionUsd === undefined) ||
    (writes && price.cacheWritePerMillionUsd === undefined)
  ) {
    return { ok: true, value: { status: "pending", priceTableVersion: table.version, id } };
  }
  const perMillion =
    BigInt(row.inputTokens) * meterDecimalUnits(price.inputPerMillionUsd) +
    BigInt(row.outputTokens) * meterDecimalUnits(price.outputPerMillionUsd) +
    BigInt(reads) * meterDecimalUnits(price.cacheReadPerMillionUsd ?? "0") +
    BigInt(writes) * meterDecimalUnits(price.cacheWritePerMillionUsd ?? "0");
  const providerCostUsd = meterDecimal((perMillion + 500_000n) / 1_000_000n);
  return {
    ok: true,
    value: {
      status: "rated",
      row:
        row.keyOrigin === "byo"
          ? { ...row, providerCostUsd }
          : { ...row, providerCostUsd, billedUsd: providerCostUsd },
    },
  };
}

export type MeterPeriod = Readonly<{ start: string; end: string }>;
export type UpstreamAdjustment = MeterPeriod &
  Readonly<{
    id: string;
    at: string;
    provider: string;
    accountRef: string;
    product: MeterProduct;
    reason: "credit" | "discount";
    deltaUsd: string;
    target?: MeterIdentity;
  }>;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type AdjustmentAllocation =
  | { ok: true; value: readonly AdjustmentMeterRow[]; unallocatedUsd: string }
  | { ok: false; error: string; unallocatedUsd?: string };

/** Compute immutable deltas using pre-adjustment charges. Call with the full eligible account period. */
export function apportionAdjustment(
  request: UpstreamAdjustment,
  rows: readonly MeterRow[],
): AdjustmentAllocation {
  const { id, provider, accountRef, product, start, end, at, reason, deltaUsd, target } = request;
  if (
    !isMeterTimestamp(start) ||
    !isMeterTimestamp(end) ||
    start >= end ||
    !isMeterTimestamp(at) ||
    !isMeterDecimal(deltaUsd) ||
    !deltaUsd.startsWith("-")
  ) {
    return { ok: false, error: "Invalid adjustment period, posting time or amount" };
  }
  const targetKey = target && meterKey(target);
  const candidates = rows.flatMap((row) => {
    if (
      row.kind === "adjustment" ||
      row.provider !== provider ||
      row.accountRef !== accountRef ||
      meterProduct(row) !== product ||
      row.at < start ||
      row.at >= end
    )
      return [];
    const key = meterKey(row);
    if (targetKey !== undefined && key !== targetKey) return [];
    const weight = meterAdjustmentWeight(row);
    return weight > 0n ? [{ row, key, weight }] : [];
  });
  const total = candidates.reduce((sum, item) => sum + item.weight, 0n);
  const requested = -meterDecimalUnits(deltaUsd);
  if (total === 0n || new Set(candidates.map(({ key }) => key)).size !== candidates.length) {
    return {
      ok: false,
      error: "Adjustment has no unambiguous platform-billed usage",
      unallocatedUsd: meterDecimal(requested),
    };
  }
  const excess = requested > total ? requested - total : 0n;
  const magnitude = requested - excess;
  const splits = candidates
    .map((item) => ({
      ...item,
      units: (magnitude * item.weight) / total,
      remainder: (magnitude * item.weight) % total,
    }))
    .sort((a, b) =>
      a.remainder === b.remainder
        ? compareText(a.row.tenantId, b.row.tenantId) ||
          compareText(a.row.teamId, b.row.teamId) ||
          compareText(a.row.id, b.row.id)
        : a.remainder > b.remainder
          ? -1
          : 1,
    );
  let residual = magnitude - splits.reduce((sum, item) => sum + item.units, 0n);
  const adjustments: AdjustmentMeterRow[] = [];
  for (const item of splits) {
    const units = item.units + (residual > 0n ? 1n : 0n);
    if (residual > 0n) residual--;
    if (units === 0n) continue;
    const { row } = item;
    const adjustment = validateMeterRow({
      kind: "adjustment",
      id: meterFactId("adjustment", [provider, accountRef, product, start, end, id, row.id]),
      tenantId: row.tenantId,
      teamId: row.teamId,
      orgId: row.orgId,
      projectId: row.projectId,
      at,
      sourceRef: id,
      provider,
      accountRef,
      product,
      billedUsd: meterDecimal(-units),
      corrects: row.id,
      upstreamAdjustmentId: id,
      reason,
      periodStart: start,
      periodEnd: end,
      ...(row.kind === "model" && { priceTableVersion: row.priceTableVersion }),
    });
    if (!adjustment.ok) return adjustment;
    if (adjustment.value.kind !== "adjustment") throw new Error("Expected validated adjustment");
    adjustments.push(adjustment.value);
  }
  return { ok: true, value: adjustments, unallocatedUsd: meterDecimal(excess) };
}

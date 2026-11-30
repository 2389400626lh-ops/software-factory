import {
  type AdjustmentMeterRow,
  canonicalJson,
  isMeterDecimal,
  isMeterTimestamp,
  type MeterRow,
  meterDecimal,
  meterDecimalUnits,
  meterKey,
  physicalObjectKey,
  type StorageMeterRow,
  validateMeterRow,
} from "@agentrail/ledger";
import { apportionAdjustment, type MeterPeriod, type UpstreamAdjustment } from "./metering.ts";

type ProviderTotals = {
  grossUsd: string;
  settledUsd: string;
};
export type ProviderStatement = ProviderTotals & { provider: string; accountRef: string } & (
    | {
        product: "model";
        inputTokens: bigint;
        outputTokens: bigint;
        cacheReadTokens: bigint;
        cacheWriteTokens: bigint;
      }
    | { product: "compute"; durationSeconds: string }
  );
export type PhysicalInventory = Parameters<typeof physicalObjectKey>[0] & {
  bucketOrigin: StorageMeterRow["bucketOrigin"];
  /** null means absent. Zero-byte objects are still physically present. */
  openingBytes: string | null;
  closingBytes: string | null;
  byteMilliseconds: string;
  billedUsd: string;
};
export type ReconciliationInput = {
  period: MeterPeriod;
  rows: readonly MeterRow[];
  statements: readonly ProviderStatement[];
  adjustments: readonly UpstreamAdjustment[];
  inventory: readonly PhysicalInventory[];
};
const tokenFields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
type TokenField = (typeof tokenFields)[number];

export type ReconciliationReport = {
  ok: boolean;
  differences: string[];
  explainedAdjustmentsUsd: string;
  unallocatedAdjustmentsUsd: string;
  byoModelTokens: Record<TokenField, string>;
  billedUsd: string;
};

function providerKey(row: { provider: string; accountRef: string }, product: string): string {
  return JSON.stringify([row.provider, row.accountRef, product]);
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** Round once per scoped physical generation and closed UTC interval. */
export function rateStorageByteTime(byteMilliseconds: bigint, usdPerGiBHour: string): string {
  const rate = meterDecimalUnits(usdPerGiBHour);
  if (byteMilliseconds < 0n || rate < 0n) throw new Error("Invalid storage price or bytes");
  const gibHour = 1024n ** 3n * 3_600_000n;
  return meterDecimal((byteMilliseconds * rate + gibHour / 2n) / gibHour);
}

function checkInventory(
  object: PhysicalInventory,
  rows: readonly StorageMeterRow[],
  period: MeterPeriod,
): string[] {
  const issues: string[] = [];
  const counts = [object.openingBytes, object.closingBytes, object.byteMilliseconds];
  if (
    counts.some((count) => count !== null && !/^(?:0|[1-9]\d*)$/.test(count)) ||
    !isMeterDecimal(object.billedUsd) ||
    object.billedUsd.startsWith("-") ||
    (object.bucketOrigin === "customer" && object.billedUsd !== "0")
  ) {
    return ["invalid inventory evidence"];
  }
  let bytes = object.openingBytes === null ? null : BigInt(object.openingBytes);
  let time = Date.parse(period.start);
  let usage = 0n;
  let deleted = false;
  const charges: StorageMeterRow[] = [];
  for (const row of [...rows].sort(
    (a, b) =>
      Date.parse(a.at) - Date.parse(b.at) ||
      Number(a.storageEvent === "deleted") - Number(b.storageEvent === "deleted"),
  )) {
    if (object.bucketOrigin !== row.bucketOrigin) issues.push("bucket origin mismatch");
    if (row.storageEvent === "period_charge") {
      charges.push(row);
      continue;
    }
    const next = Date.parse(row.at);
    usage += (bytes ?? 0n) * BigInt(next - time);
    time = next;
    if (row.storageEvent === "created" && bytes === null && !deleted) {
      bytes = BigInt(row.deltaBytes);
    } else if (
      row.storageEvent === "deleted" &&
      bytes !== null &&
      BigInt(row.deltaBytes) === -bytes
    ) {
      bytes = null;
      deleted = true;
    } else {
      issues.push("invalid physical lifecycle");
    }
  }
  usage += (bytes ?? 0n) * BigInt(Date.parse(period.end) - time);
  if (
    String(bytes ?? "") !== (object.closingBytes ?? "") ||
    usage.toString() !== object.byteMilliseconds
  ) {
    issues.push("physical inventory or byte-time mismatch");
  }
  const charge = charges[0];
  if (
    charges.length > 1 ||
    (charge?.storageEvent === "period_charge" && charge.byteMilliseconds !== usage.toString()) ||
    (charge?.billedUsd ?? "0") !== object.billedUsd
  ) {
    issues.push("storage billing mismatch");
  }
  return issues;
}

/** Close a UTC period against independent statements and per-generation physical inventory. */
export function reconcilePeriod(input: ReconciliationInput): ReconciliationReport {
  const { period, rows, statements, adjustments, inventory } = input;
  const { start, end } = period;
  const differences: string[] = [];
  const byoTokens = {
    inputTokens: 0n,
    outputTokens: 0n,
    cacheReadTokens: 0n,
    cacheWriteTokens: 0n,
  };
  if (!isMeterTimestamp(start) || !isMeterTimestamp(end) || start >= end) {
    return {
      ok: false,
      differences: ["Invalid reconciliation period"],
      explainedAdjustmentsUsd: "0",
      unallocatedAdjustmentsUsd: "0",
      byoModelTokens: {
        inputTokens: "0",
        outputTokens: "0",
        cacheReadTokens: "0",
        cacheWriteTokens: "0",
      },
      billedUsd: "0",
    };
  }
  const originalRows: Exclude<MeterRow, AdjustmentMeterRow>[] = [];
  const posted = new Map<string, AdjustmentMeterRow>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.imported) continue;
    if (
      row.kind === "storage" &&
      row.storageEvent === "period_charge" &&
      row.periodStart < end &&
      row.periodEnd > start &&
      (row.periodStart !== start || row.periodEnd !== end)
    ) {
      differences.push(`Storage charge interval differs from close ${meterKey(row)}`);
      continue;
    }
    const inPeriod =
      row.kind === "adjustment" || (row.kind === "storage" && row.storageEvent === "period_charge")
        ? row.periodStart === start && row.periodEnd === end
        : row.at >= start && row.at < end;
    if (!inPeriod) continue;
    const key = meterKey(row);
    if (!validateMeterRow(row).ok || seen.has(key)) {
      differences.push(`Duplicate or invalid metering fact ${key}`);
      continue;
    }
    seen.add(key);
    if (row.kind === "adjustment") posted.set(key, row);
    else originalRows.push(row);
  }

  const expected = new Set<string>();
  const settledDeltas = new Map<string, bigint>();
  let explained = 0n;
  let unallocated = 0n;
  for (const adjustment of adjustments) {
    const allocated = apportionAdjustment(adjustment, originalRows);
    const inPeriod = adjustment.start === start && adjustment.end === end;
    if (inPeriod && allocated.unallocatedUsd && allocated.unallocatedUsd !== "0") {
      unallocated += meterDecimalUnits(allocated.unallocatedUsd);
      differences.push(
        `Unallocated upstream adjustment ${adjustment.id}: ${allocated.unallocatedUsd} USD`,
      );
    }
    if (!inPeriod || !allocated.ok) {
      differences.push(`Unattributed upstream adjustment ${adjustment.id}`);
      continue;
    }
    for (const row of allocated.value) {
      const key = meterKey(row);
      if (expected.has(key) || canonicalJson(row) !== canonicalJson(posted.get(key))) {
        differences.push(`Missing, duplicate or mismatched adjustment ${key}`);
        continue;
      }
      expected.add(key);
      const units = meterDecimalUnits(row.billedUsd);
      const group = providerKey(row, row.product);
      settledDeltas.set(group, (settledDeltas.get(group) ?? 0n) + units);
      explained += units;
    }
  }
  for (const key of posted.keys()) {
    if (!expected.has(key)) differences.push(`Unexpected posted adjustment ${key}`);
  }

  for (const row of originalRows) {
    if (row.kind !== "model" || row.keyOrigin !== "byo") continue;
    for (const field of tokenFields) byoTokens[field] += BigInt(row[field] ?? 0);
  }
  const providerUsage = originalRows.filter(
    (row): row is Extract<MeterRow, { kind: "model" | "compute_hosted" }> =>
      (row.kind === "model" && row.keyOrigin === "platform") || row.kind === "compute_hosted",
  );
  const providerGroups = groupBy(providerUsage, (row) =>
    providerKey(row, row.kind === "model" ? "model" : "compute"),
  );
  const statementGroups = groupBy(statements, (row) => providerKey(row, row.product));
  for (const key of new Set([...providerGroups.keys(), ...statementGroups.keys()])) {
    const group = providerGroups.get(key) ?? [];
    const matches = statementGroups.get(key);
    const statement = matches?.[0];
    if (matches?.length !== 1 || !statement) {
      differences.push(`Missing or duplicate provider statement ${key}`);
      continue;
    }
    const gross = group.reduce((sum, row) => sum + meterDecimalUnits(row.providerCostUsd), 0n);
    const settled = gross + (settledDeltas.get(key) ?? 0n);
    if (
      meterDecimal(gross) !== statement.grossUsd ||
      meterDecimal(settled) !== statement.settledUsd
    ) {
      differences.push(
        `Provider USD mismatch ${key}: gross ${meterDecimal(gross)} vs ${statement.grossUsd}, settled ${meterDecimal(settled)} vs ${statement.settledUsd}`,
      );
    }
    if (statement.product === "model") {
      for (const field of tokenFields) {
        const actual = group.reduce(
          (sum, row) => sum + (row.kind === "model" ? BigInt(row[field] ?? 0) : 0n),
          0n,
        );
        if (actual !== statement[field]) differences.push(`Provider ${field} mismatch ${key}`);
      }
    } else {
      const duration = group.reduce(
        (sum, row) =>
          sum + (row.kind === "compute_hosted" ? meterDecimalUnits(row.durationSeconds) : 0n),
        0n,
      );
      if (meterDecimal(duration) !== statement.durationSeconds)
        differences.push(`Provider duration mismatch ${key}`);
    }
  }

  const objects = groupBy(
    originalRows.filter((row) => row.kind === "storage"),
    physicalObjectKey,
  );
  const inventoryGroups = groupBy(inventory, physicalObjectKey);
  for (const key of new Set([...objects.keys(), ...inventoryGroups.keys()])) {
    const matches = inventoryGroups.get(key);
    const object = matches?.[0];
    if (matches?.length !== 1 || !object)
      differences.push(`Missing or duplicate inventory evidence ${key}`);
    else
      differences.push(
        ...checkInventory(object, objects.get(key) ?? [], period).map((issue) => `${issue} ${key}`),
      );
  }
  let billed = 0n;
  for (const row of [...originalRows, ...posted.values()]) {
    if (row.kind !== "compute_byo") billed += meterDecimalUnits(row.billedUsd);
  }
  return {
    ok: differences.length === 0,
    differences,
    explainedAdjustmentsUsd: meterDecimal(explained),
    unallocatedAdjustmentsUsd: meterDecimal(unallocated),
    byoModelTokens: {
      inputTokens: byoTokens.inputTokens.toString(),
      outputTokens: byoTokens.outputTokens.toString(),
      cacheReadTokens: byoTokens.cacheReadTokens.toString(),
      cacheWriteTokens: byoTokens.cacheWriteTokens.toString(),
    },
    billedUsd: meterDecimal(billed),
  };
}

import { createHash } from "node:crypto";
import { canonicalJson } from "./merge.ts";

/** Canonical fixed-point USD, with up to 12 decimal places. */
export type MeterDecimal = string;
const DECIMAL_SCALE = 1_000_000_000_000n;
const DECIMAL_PLACES = 12;

export function isMeterDecimal(value: unknown): value is MeterDecimal {
  return (
    typeof value === "string" &&
    /^-?(?:0|[1-9]\d*)(?:\.\d{0,11}[1-9])?$/.test(value) &&
    value !== "-0"
  );
}

export function meterDecimalUnits(value: MeterDecimal): bigint {
  if (!isMeterDecimal(value)) throw new Error("Invalid meter decimal");
  const [whole = "0", fraction = ""] = value.replace(/^-/, "").split(".");
  const units = BigInt(whole) * DECIMAL_SCALE + BigInt(fraction.padEnd(DECIMAL_PLACES, "0"));
  return value.startsWith("-") ? -units : units;
}

export function meterDecimal(units: bigint): MeterDecimal {
  const absolute = units < 0n ? -units : units;
  const fraction = (absolute % DECIMAL_SCALE)
    .toString()
    .padStart(DECIMAL_PLACES, "0")
    .replace(/0+$/, "");
  return `${units < 0n ? "-" : ""}${absolute / DECIMAL_SCALE}${fraction ? `.${fraction}` : ""}`;
}

export type MeterIdentity = Readonly<{ tenantId: string; teamId: string; id: string }>;
export type MeterAttribution = Readonly<{
  tenantId: string;
  teamId: string;
  orgId: string;
  projectId: string;
  at: string;
}>;
type MeterBase = MeterIdentity &
  MeterAttribution &
  Readonly<{ sourceRef: string }> &
  (
    | Readonly<{ imported: true; sourceBillingIdentity: MeterIdentity }>
    | Readonly<{ imported?: false; sourceBillingIdentity?: never }>
  );

type ProviderAccount = Readonly<{ provider: string; accountRef: string }>;
export type ModelMeterRow = MeterBase &
  ProviderAccount &
  Readonly<{
    kind: "model";
    source: "model_proxy";
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    priceTableVersion: string;
    providerCostUsd: MeterDecimal;
  }> &
  (
    | Readonly<{ keyOrigin: "byo"; billedUsd: "0" }>
    | Readonly<{ keyOrigin: "platform"; billedUsd: MeterDecimal }>
  );

type ComputeFact = ProviderAccount & Readonly<{ durationSeconds: MeterDecimal }>;
type HostedComputeFact = ComputeFact &
  Readonly<{
    kind: "compute_hosted";
    computeOrigin: "hosted";
    providerCostUsd: MeterDecimal;
    platformFeeUsd: MeterDecimal;
    billedUsd: MeterDecimal;
  }>;
type ByoComputeFact = ComputeFact &
  Readonly<{
    kind: "compute_byo";
    computeOrigin: "byo_worker" | "byo_account";
    platformFeeUsd?: never;
    billedUsd?: never;
    providerCostUsd?: never;
  }>;

export type HostedComputeMeterRow = MeterBase & HostedComputeFact;
export type ByoComputeMeterRow = MeterBase & ByoComputeFact;

type StorageObject = Readonly<{
  kind: "storage";
  bucketRef: string;
  objectSha256: string;
  /** A fresh generation is required when a deleted digest is stored again. */
  objectVersion: string;
}>;
type StorageBilling =
  | Readonly<{ bucketOrigin: "customer"; billedUsd: "0" }>
  | Readonly<{ bucketOrigin: "platform"; billedUsd: MeterDecimal }>;
type StorageActivity =
  | Readonly<{ storageEvent: "created" | "deleted"; deltaBytes: string; billedUsd: "0" }>
  | Readonly<{
      storageEvent: "period_charge";
      deltaBytes: "0";
      periodStart: string;
      periodEnd: string;
      byteMilliseconds: string;
    }>;
type StorageFact = ProviderAccount & StorageObject & StorageBilling & StorageActivity;
export type StorageMeterRow = MeterBase & StorageFact;

export type MeterProduct = "model" | "compute" | "storage";
export type AdjustmentMeterRow = MeterBase &
  ProviderAccount &
  Readonly<{
    kind: "adjustment";
    corrects: string;
    upstreamAdjustmentId: string;
    reason: "credit" | "discount";
    periodStart: string;
    periodEnd: string;
    billedUsd: MeterDecimal;
  }> &
  (
    | Readonly<{ product: "model"; priceTableVersion: string }>
    | Readonly<{ product: "compute" | "storage"; priceTableVersion?: never }>
  );

export type MeterRow =
  | ModelMeterRow
  | HostedComputeMeterRow
  | ByoComputeMeterRow
  | StorageMeterRow
  | AdjustmentMeterRow;
export type MeterResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function meterKey({ tenantId, teamId, id }: MeterIdentity): string {
  return [tenantId, teamId, id].map((part) => `${part.length}:${part}`).join("/");
}

export function meterFactId(metric: string, source: readonly string[]): string {
  return createHash("sha256")
    .update(JSON.stringify([metric, ...source]))
    .digest("hex");
}

/** sourceRef identifies a confirmed fenced allocation-to-release interval. */
export function computeMeterRow(
  row: MeterAttribution & { sourceRef: string } & (HostedComputeFact | ByoComputeFact),
): HostedComputeMeterRow | ByoComputeMeterRow {
  return { ...row, id: meterFactId("compute", [row.provider, row.accountRef, row.sourceRef]) };
}

type PhysicalObject = Pick<
  StorageMeterRow,
  "tenantId" | "teamId" | "bucketRef" | "provider" | "accountRef" | "objectSha256" | "objectVersion"
>;

export function physicalObjectKey(object: PhysicalObject): string {
  return JSON.stringify([
    object.tenantId,
    object.teamId,
    object.provider,
    object.accountRef,
    object.bucketRef,
    object.objectSha256,
    object.objectVersion,
  ]);
}

/** Call after a verified create/final delete, or to rate one physical generation for a closed period. */
export function storageMeterRow(row: MeterAttribution & StorageFact): StorageMeterRow {
  const id = storageFactId(row);
  return { ...row, id, sourceRef: id };
}

function storageFactId(row: StorageFact): string {
  return meterFactId(row.storageEvent, [
    row.provider,
    row.accountRef,
    row.bucketRef,
    row.objectSha256,
    row.objectVersion,
    ...(row.storageEvent === "period_charge" ? [row.periodStart, row.periodEnd] : []),
  ]);
}

export function isMeterTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value))
    return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(row: Record<string, unknown>, ...keys: string[]): boolean {
  return keys.every((key) => typeof row[key] === "string" && row[key].trim().length > 0);
}

function nonnegative(value: unknown): value is MeterDecimal {
  return isMeterDecimal(value) && !value.startsWith("-");
}

function tokenCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const BASE_FIELDS = [
  "tenantId",
  "teamId",
  "orgId",
  "projectId",
  "id",
  "at",
  "sourceRef",
  "imported",
  "sourceBillingIdentity",
  "kind",
  "provider",
  "accountRef",
];
const KIND_FIELDS = {
  model: [
    "source",
    "model",
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "priceTableVersion",
    "keyOrigin",
    "providerCostUsd",
    "billedUsd",
  ],
  compute_hosted: [
    "computeOrigin",
    "durationSeconds",
    "providerCostUsd",
    "platformFeeUsd",
    "billedUsd",
  ],
  compute_byo: ["computeOrigin", "durationSeconds"],
  storage: [
    "bucketOrigin",
    "bucketRef",
    "objectSha256",
    "objectVersion",
    "deltaBytes",
    "billedUsd",
    "storageEvent",
    "periodStart",
    "periodEnd",
    "byteMilliseconds",
  ],
  adjustment: [
    "corrects",
    "upstreamAdjustmentId",
    "reason",
    "periodStart",
    "periodEnd",
    "priceTableVersion",
    "product",
    "billedUsd",
  ],
} satisfies Record<MeterRow["kind"], string[]>;

function validStorageActivity(row: Record<string, unknown>): boolean {
  if (row.storageEvent === "period_charge") {
    return (
      row.deltaBytes === "0" &&
      isMeterTimestamp(row.periodStart) &&
      isMeterTimestamp(row.periodEnd) &&
      row.periodStart < row.periodEnd &&
      row.at === row.periodStart &&
      typeof row.byteMilliseconds === "string" &&
      /^(?:0|[1-9]\d*)$/.test(row.byteMilliseconds)
    );
  }
  if (
    row.billedUsd !== "0" ||
    "periodStart" in row ||
    "periodEnd" in row ||
    "byteMilliseconds" in row ||
    typeof row.deltaBytes !== "string"
  )
    return false;
  return (
    (row.storageEvent === "created" && /^(?:0|[1-9]\d*)$/.test(row.deltaBytes)) ||
    (row.storageEvent === "deleted" && /^(?:0|-[1-9]\d*)$/.test(row.deltaBytes))
  );
}

function validKind(row: Record<string, unknown>): boolean {
  switch (row.kind) {
    case "model":
      return (
        row.source === "model_proxy" &&
        strings(row, "model", "priceTableVersion") &&
        tokenCount(row.inputTokens) &&
        tokenCount(row.outputTokens) &&
        (!("cacheReadTokens" in row) || tokenCount(row.cacheReadTokens)) &&
        (!("cacheWriteTokens" in row) || tokenCount(row.cacheWriteTokens)) &&
        nonnegative(row.providerCostUsd) &&
        ((row.keyOrigin === "platform" && row.billedUsd === row.providerCostUsd) ||
          (row.keyOrigin === "byo" && row.billedUsd === "0"))
      );
    case "compute_hosted":
      return (
        row.computeOrigin === "hosted" &&
        nonnegative(row.durationSeconds) &&
        nonnegative(row.providerCostUsd) &&
        nonnegative(row.platformFeeUsd) &&
        nonnegative(row.billedUsd) &&
        meterDecimalUnits(row.billedUsd) ===
          meterDecimalUnits(row.providerCostUsd) + meterDecimalUnits(row.platformFeeUsd)
      );
    case "compute_byo":
      return (
        (row.computeOrigin === "byo_worker" || row.computeOrigin === "byo_account") &&
        nonnegative(row.durationSeconds)
      );
    case "storage":
      return (
        strings(row, "bucketRef", "objectVersion") &&
        typeof row.objectSha256 === "string" &&
        /^[0-9a-f]{64}$/.test(row.objectSha256) &&
        validStorageActivity(row) &&
        ((row.bucketOrigin === "platform" && nonnegative(row.billedUsd)) ||
          (row.bucketOrigin === "customer" && row.billedUsd === "0"))
      );
    case "adjustment":
      return (
        strings(row, "corrects", "upstreamAdjustmentId") &&
        (row.reason === "credit" || row.reason === "discount") &&
        isMeterTimestamp(row.periodStart) &&
        isMeterTimestamp(row.periodEnd) &&
        row.periodStart < row.periodEnd &&
        isMeterDecimal(row.billedUsd) &&
        row.billedUsd.startsWith("-") &&
        (row.product === "model"
          ? strings(row, "priceTableVersion")
          : (row.product === "compute" || row.product === "storage") &&
            !("priceTableVersion" in row))
      );
    default:
      return false;
  }
}

export function validateMeterRow(value: unknown): MeterResult<MeterRow> {
  if (
    !isRecord(value) ||
    !strings(
      value,
      "tenantId",
      "teamId",
      "orgId",
      "projectId",
      "id",
      "sourceRef",
      "provider",
      "accountRef",
    ) ||
    !isMeterTimestamp(value.at) ||
    typeof value.kind !== "string" ||
    !Object.hasOwn(KIND_FIELDS, value.kind)
  ) {
    return { ok: false, error: "Invalid metering row attribution or kind" };
  }
  const allowed = [...BASE_FIELDS, ...KIND_FIELDS[value.kind as MeterRow["kind"]]];
  if (
    Object.getOwnPropertyNames(value).some((key) => !allowed.includes(key)) ||
    !validKind(value)
  ) {
    return { ok: false, error: "Invalid fields for metering row kind" };
  }
  const identity = value.sourceBillingIdentity;
  if (
    value.imported === true
      ? !isRecord(identity) ||
        !strings(identity, "tenantId", "teamId", "id") ||
        Object.getOwnPropertyNames(identity).length !== 3
      : ("imported" in value && value.imported !== false) || "sourceBillingIdentity" in value
  ) {
    return { ok: false, error: "Invalid imported billing identity" };
  }
  const row = value as MeterRow;
  if (
    row.kind === "storage" &&
    !row.imported &&
    (row.id !== storageFactId(row) || row.sourceRef !== row.id)
  ) {
    return { ok: false, error: "Storage row must identify a physical transition" };
  }
  if (
    row.kind === "model" &&
    !row.imported &&
    row.id !== meterFactId("model", [row.provider, row.accountRef, row.sourceRef])
  ) {
    return { ok: false, error: "Model row must identify provider usage" };
  }
  return { ok: true, value: row };
}

export function meterProduct(row: Exclude<MeterRow, AdjustmentMeterRow>): MeterProduct {
  return row.kind === "compute_hosted" || row.kind === "compute_byo" ? "compute" : row.kind;
}

/** Only upstream provider charges qualify. A hosted compute fee is outside that basis. */
export function meterAdjustmentWeight(row: MeterRow): bigint {
  if (
    row.kind === "adjustment" ||
    row.kind === "compute_byo" ||
    row.imported ||
    row.billedUsd === "0"
  )
    return 0n;
  return meterDecimalUnits(row.kind === "compute_hosted" ? row.providerCostUsd : row.billedUsd);
}

export function matchesAdjustmentTarget(
  adjustment: AdjustmentMeterRow,
  original: MeterRow,
): boolean {
  return (
    original.kind !== "adjustment" &&
    original.kind !== "compute_byo" &&
    meterAdjustmentWeight(original) > 0n &&
    meterKey({ ...adjustment, id: adjustment.corrects }) === meterKey(original) &&
    original.orgId === adjustment.orgId &&
    original.projectId === adjustment.projectId &&
    original.provider === adjustment.provider &&
    original.accountRef === adjustment.accountRef &&
    meterProduct(original) === adjustment.product &&
    (original.kind !== "model" || original.priceTableVersion === adjustment.priceTableVersion) &&
    original.at >= adjustment.periodStart &&
    original.at < adjustment.periodEnd
  );
}

/** Bind to one team transaction. Insert is conflict-safe and returns the existing immutable fact. */
export interface MeterWriteTransaction {
  findFact(key: string): Promise<MeterRow | undefined>;
  insertFact(key: string, row: MeterRow): Promise<MeterRow | undefined>;
  enqueue(key: string, row: MeterRow): Promise<void>;
}

export async function appendMeterRow(
  tx: MeterWriteTransaction,
  candidate: unknown,
): Promise<MeterResult<"appended" | "duplicate">> {
  const validated = validateMeterRow(candidate);
  if (!validated.ok) return validated;
  const row = validated.value;
  if (row.kind === "adjustment" && !row.imported) {
    const original = await tx.findFact(meterKey({ ...row, id: row.corrects }));
    if (!original || !matchesAdjustmentTarget(row, original)) {
      return { ok: false, error: "Adjustment does not match a platform-billed original" };
    }
  }
  const key = meterKey(row);
  const existing = await tx.insertFact(key, row);
  if (existing) {
    return canonicalJson(existing) === canonicalJson(row)
      ? { ok: true, value: "duplicate" }
      : { ok: false, error: "Conflicting metering fact requires reconciliation" };
  }
  if (!row.imported) await tx.enqueue(key, row);
  return { ok: true, value: "appended" };
}

/** Apply inside the hosted migration, then install P3-30 scope policies on both tables. */
// Keep in sync with the metering block in the hosted schema. Requires hosted team provisioning.
export const METERING_SCHEMA_SQL = `
CREATE TABLE hosted.meter_rows (
  tenant_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true),'')::uuid,
  team_id text NOT NULL DEFAULT NULLIF(current_setting('app.team_id', true),''),
  id text NOT NULL,
  org_id text NOT NULL,
  project_id text NOT NULL,
  at timestamptz NOT NULL,
  source_ref text NOT NULL,
  imported boolean NOT NULL DEFAULT false,
  source_tenant_id text,
  source_team_id text,
  source_id text,
  kind text NOT NULL CHECK (kind IN ('model', 'compute_hosted', 'compute_byo', 'storage', 'adjustment')),
  provider text NOT NULL,
  account_ref text NOT NULL,
  provider_cost_usd numeric,
  platform_fee_usd numeric,
  billed_usd numeric,
  source text,
  key_origin text,
  model text,
  input_tokens bigint,
  output_tokens bigint,
  cache_read_tokens bigint,
  cache_write_tokens bigint,
  price_table_version text,
  compute_origin text,
  duration_seconds numeric,
  bucket_origin text,
  bucket_ref text,
  object_sha256 text,
  object_version text,
  delta_bytes numeric,
  storage_event text,
  byte_milliseconds numeric,
  corrects text,
  upstream_adjustment_id text,
  reason text,
  product text,
  period_start timestamptz,
  period_end timestamptz,
  adjustable boolean GENERATED ALWAYS AS (COALESCE(
    (kind IN ('model', 'storage') AND billed_usd > 0)
    OR (kind = 'compute_hosted' AND provider_cost_usd > 0), false
  )) STORED,
  target_adjustable boolean GENERATED ALWAYS AS (CASE WHEN kind = 'adjustment' THEN true END) STORED,
  PRIMARY KEY (tenant_id, team_id, id),
  FOREIGN KEY (tenant_id, team_id) REFERENCES hosted.team_versions (tenant_id, team_id),
  UNIQUE (tenant_id, team_id, id, imported),
  UNIQUE (tenant_id, team_id, id, adjustable),
  CHECK (
    (imported AND source_tenant_id IS NOT NULL AND source_team_id IS NOT NULL AND source_id IS NOT NULL)
    OR (NOT imported AND source_tenant_id IS NULL AND source_team_id IS NULL AND source_id IS NULL)
  ),
  CHECK (billed_usd IS NULL OR billed_usd::text NOT IN ('NaN', 'Infinity', '-Infinity')),
  CHECK (provider_cost_usd IS NULL OR (provider_cost_usd >= 0 AND provider_cost_usd < 'Infinity'::numeric)),
  CHECK (platform_fee_usd IS NULL OR (platform_fee_usd >= 0 AND platform_fee_usd < 'Infinity'::numeric)),
  CHECK (kind <> 'compute_byo' OR (
    compute_origin IS NOT NULL AND compute_origin IN ('byo_worker', 'byo_account')
    AND provider_cost_usd IS NULL AND platform_fee_usd IS NULL AND billed_usd IS NULL
  )),
  CHECK (kind <> 'compute_hosted' OR (
    compute_origin IS NOT NULL AND compute_origin = 'hosted'
    AND provider_cost_usd IS NOT NULL AND platform_fee_usd IS NOT NULL
    AND billed_usd IS NOT NULL AND billed_usd >= 0
    AND billed_usd = provider_cost_usd + platform_fee_usd
  )),
  CHECK (kind = 'compute_hosted' OR platform_fee_usd IS NULL),
  CHECK (kind <> 'model' OR (
    source IS NOT NULL AND source = 'model_proxy'
    AND key_origin IS NOT NULL AND provider_cost_usd IS NOT NULL AND billed_usd IS NOT NULL
    AND ((key_origin = 'platform' AND billed_usd = provider_cost_usd)
      OR (key_origin = 'byo' AND billed_usd = 0))
  )),
  CHECK (kind <> 'storage' OR (
    bucket_origin IS NOT NULL AND billed_usd IS NOT NULL AND storage_event IS NOT NULL
    AND ((storage_event IN ('created', 'deleted') AND billed_usd = 0) OR storage_event = 'period_charge')
    AND ((bucket_origin = 'platform' AND billed_usd >= 0)
      OR (bucket_origin = 'customer' AND billed_usd = 0))
  )),
  CHECK (kind <> 'adjustment' OR (
    corrects IS NOT NULL AND upstream_adjustment_id IS NOT NULL AND billed_usd IS NOT NULL AND billed_usd < 0
  )),
  FOREIGN KEY (tenant_id, team_id, corrects, target_adjustable)
    REFERENCES hosted.meter_rows (tenant_id, team_id, id, adjustable)
);

CREATE TABLE hosted.meter_billing_outbox (
  tenant_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true),'')::uuid,
  team_id text NOT NULL DEFAULT NULLIF(current_setting('app.team_id', true),''),
  id text NOT NULL,
  imported boolean NOT NULL DEFAULT false CHECK (NOT imported),
  attempted boolean NOT NULL DEFAULT false,
  receipt text CHECK (receipt IS NULL OR (attempted AND length(btrim(receipt)) > 0)),
  PRIMARY KEY (tenant_id, team_id, id),
  FOREIGN KEY (tenant_id, team_id) REFERENCES hosted.team_versions (tenant_id, team_id),
  FOREIGN KEY (tenant_id, team_id, id, imported) REFERENCES hosted.meter_rows (tenant_id, team_id, id, imported)
);

ALTER TABLE hosted.meter_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE hosted.meter_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY team_rows ON hosted.meter_rows FOR ALL TO sf_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true),'')::uuid AND team_id = NULLIF(current_setting('app.team_id', true),''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true),'')::uuid AND team_id = NULLIF(current_setting('app.team_id', true),''));
GRANT SELECT,INSERT,UPDATE,DELETE ON hosted.meter_rows TO sf_app;

ALTER TABLE hosted.meter_billing_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE hosted.meter_billing_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY team_rows ON hosted.meter_billing_outbox FOR ALL TO sf_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true),'')::uuid AND team_id = NULLIF(current_setting('app.team_id', true),''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true),'')::uuid AND team_id = NULLIF(current_setting('app.team_id', true),''));
GRANT SELECT,INSERT,UPDATE,DELETE ON hosted.meter_billing_outbox TO sf_app;
`;

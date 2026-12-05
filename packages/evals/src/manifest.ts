import { requestDigest } from "@agentrail/core";

export type Outcome = "accept" | "decline";
export type Classification = "restricted" | "unrestricted";

export interface ReplaySource {
  id: string;
  family: string;
  contentDigest: string;
  /** Effective classification includes inherited restrictions on derivatives. */
  classification: Classification;
}

export interface ReplayCase {
  id: string;
  split: "test" | "holdout";
  sourceIds: string[];
  /** Content address of the sanitized input, observations, policy and artifact bindings. */
  baseSnapshot: string;
  expectedGates: Record<string, boolean>;
  humanOutcome: Outcome;
  humanReviewMs?: number;
}

export interface CaseManifest {
  version: 1;
  classification: Classification;
  sources: ReplaySource[];
  trainingSources: string[];
  promptSources: string[];
  cases: ReplayCase[];
}

export const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const digest = (v: unknown): v is string =>
  typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v) && v.length === 71;
export const name = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
// Reject unrecognized provenance fields so v1 never silently ignores a newer policy.
const onlyKeys = (v: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(v).every((key) => keys.includes(key));
const classification = (v: unknown): v is Classification =>
  v === "restricted" || v === "unrestricted";
const names = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every(name) && new Set(v).size === v.length;
export const outcome = (v: unknown): v is Outcome => v === "accept" || v === "decline";
export const gates = (v: unknown): v is Record<string, boolean> =>
  record(v) && Object.entries(v).every(([k, b]) => name(k) && typeof b === "boolean");

function validCase(v: unknown): v is ReplayCase {
  return (
    record(v) &&
    onlyKeys(v, [
      "id",
      "split",
      "sourceIds",
      "baseSnapshot",
      "expectedGates",
      "humanOutcome",
      "humanReviewMs",
    ]) &&
    name(v.id) &&
    (v.split === "test" || v.split === "holdout") &&
    names(v.sourceIds) &&
    v.sourceIds.length > 0 &&
    digest(v.baseSnapshot) &&
    gates(v.expectedGates) &&
    Object.keys(v.expectedGates).length > 0 &&
    outcome(v.humanOutcome) &&
    (v.humanReviewMs === undefined ||
      (typeof v.humanReviewMs === "number" &&
        Number.isSafeInteger(v.humanReviewMs) &&
        v.humanReviewMs >= 0))
  );
}

function validManifest(v: unknown): v is CaseManifest {
  return (
    record(v) &&
    onlyKeys(v, [
      "version",
      "classification",
      "sources",
      "trainingSources",
      "promptSources",
      "cases",
    ]) &&
    v.version === 1 &&
    classification(v.classification) &&
    names(v.trainingSources) &&
    names(v.promptSources) &&
    Array.isArray(v.sources) &&
    v.sources.every(
      (s) =>
        record(s) &&
        onlyKeys(s, ["id", "family", "contentDigest", "classification"]) &&
        name(s.id) &&
        name(s.family) &&
        digest(s.contentDigest) &&
        classification(s.classification),
    ) &&
    names(v.sources.map((s) => s.id)) &&
    Array.isArray(v.cases) &&
    v.cases.length > 0 &&
    v.cases.every(validCase) &&
    names(v.cases.map((c) => c.id))
  );
}

export function checkLeakage(manifest: CaseManifest) {
  const catalog = new Map(manifest.sources.map((s) => [s.id, s]));
  for (const s of catalog.values()) {
    if (manifest.classification === "unrestricted" && s.classification === "restricted")
      return { code: "restricted-source" as const, sourceId: s.id };
  }
  const reservedIds = new Set(manifest.cases.map((c) => c.id));
  const reservedFamilies = new Map<string, ReplayCase["split"]>();
  const reservedContent = new Set<string>();
  for (const c of manifest.cases) {
    reservedContent.add(c.baseSnapshot);
    for (const id of c.sourceIds) {
      const source = catalog.get(id);
      if (!source) return { code: "unknown-source" as const, sourceId: id };
      const previous = reservedFamilies.get(source.family);
      if (previous && previous !== c.split) return { code: "case-leakage" as const, sourceId: id };
      reservedFamilies.set(source.family, c.split);
      reservedContent.add(source.contentDigest);
    }
  }
  for (const id of [...manifest.trainingSources, ...manifest.promptSources]) {
    const source = catalog.get(id);
    if (!source) return { code: "unknown-source" as const, sourceId: id };
    if (
      reservedFamilies.has(source.family) ||
      reservedContent.has(source.contentDigest) ||
      reservedIds.has(id)
    )
      return { code: "case-leakage" as const, sourceId: id };
  }
  return null;
}

/** The expected digest comes from the independently frozen manifest. */
export function loadCaseManifest(json: string, expectedDigest: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ok: false as const, error: { code: "invalid-manifest" as const } };
  }
  if (!validManifest(parsed))
    return { ok: false as const, error: { code: "invalid-manifest" as const } };
  const manifestDigest = requestDigest(parsed);
  if (manifestDigest !== expectedDigest)
    return { ok: false as const, error: { code: "manifest-pin-mismatch" as const } };
  const error = checkLeakage(parsed);
  if (error) return { ok: false as const, error };
  return { ok: true as const, manifest: parsed, manifestDigest };
}

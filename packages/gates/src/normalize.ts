/**
 * Checks what an evaluator returned before the engine records it.
 *
 * Evaluators are the contributor surface, so the engine treats their output as an edge: a
 * result outside the contract becomes an `error`, and fields that would not fit the event and
 * evidence-card schemas are dropped or repaired here. Everything after this trusts the types.
 */
import type { EvidenceLink, GateFinding, GateOutcome } from "./contract.ts";
import { capText, oneLine } from "./text.ts";
import type { GateLimits, RecordedResult } from "./types.ts";

export const DEFAULT_LIMITS: GateLimits = { detailChars: 8_000, findings: 100 };

const RESULTS: ReadonlySet<string> = new Set(["pass", "fail", "inconclusive", "error"]);
const SEVERITIES: ReadonlySet<string> = new Set(["info", "low", "medium", "high"]);
const EVIDENCE_KINDS: ReadonlySet<string> = new Set([
  "log",
  "junit",
  "screenshot",
  "findings",
  "check_run",
  "metrics",
  "transcript",
  "report",
  "other",
]);
const SHA256_REF = /^sha256:[a-f0-9]{64}$/;
const METRIC_KEY = /^[a-z][a-z0-9_.]*$/;

const DEFAULT_SUMMARY: Record<RecordedResult, string> = {
  pass: "Passed",
  fail: "Failed",
  inconclusive: "Inconclusive",
  error: "The gate could not run",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

/** An `error` outcome made by the engine itself. */
export function engineError(summary: string, detail?: string): GateOutcome {
  return { result: "error", summary: oneLine(summary), ...(detail ? { detail } : {}) };
}

function findingOf(value: unknown): GateFinding | undefined {
  if (!isRecord(value)) return undefined;
  const message = text(value.message);
  if (message === undefined) return undefined;
  const finding: GateFinding = {
    severity: SEVERITIES.has(value.severity as string)
      ? (value.severity as GateFinding["severity"])
      : "info",
    message,
  };
  const path = text(value.path);
  if (path !== undefined) finding.path = path;
  if (Number.isSafeInteger(value.line) && (value.line as number) >= 1) {
    finding.line = value.line as number;
  }
  const test = text(value.test);
  if (test !== undefined) finding.test = test;
  return finding;
}

function evidenceOf(value: unknown): EvidenceLink | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.hash !== "string" || !SHA256_REF.test(value.hash)) return undefined;
  if (!EVIDENCE_KINDS.has(value.kind as string)) return undefined;
  const link: EvidenceLink = { hash: value.hash, kind: value.kind as EvidenceLink["kind"] };
  const label = text(value.label);
  if (label !== undefined) link.label = label;
  const mediaType = text(value.mediaType);
  if (mediaType !== undefined) link.mediaType = mediaType;
  const url = text(value.url);
  if (url !== undefined && URL.canParse(url)) link.url = url;
  return link;
}

/** Metric names in the event schema are lowercase with digits, "_" and ".". */
function metricKey(key: string): string {
  if (METRIC_KEY.test(key)) return key;
  const cleaned = key.toLowerCase().replace(/[^a-z0-9_.]+/g, "_");
  return /^[a-z]/.test(cleaned) ? cleaned : `m_${cleaned}`;
}

function metricsOf(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const metrics: Record<string, number> = {};
  for (const [key, number] of Object.entries(value)) {
    if (typeof number === "number" && Number.isFinite(number)) metrics[metricKey(key)] = number;
  }
  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

/** Turns whatever an evaluator returned into a GateOutcome the schemas accept. */
export function normalizeOutcome(raw: unknown, limits: GateLimits = DEFAULT_LIMITS): GateOutcome {
  if (!isRecord(raw)) return engineError("The evaluator returned no outcome");
  if (typeof raw.result !== "string" || !RESULTS.has(raw.result)) {
    return engineError(`The evaluator returned an invalid result: ${JSON.stringify(raw.result)}`);
  }
  const result = raw.result as RecordedResult;
  const summary = typeof raw.summary === "string" ? oneLine(raw.summary) : "";
  const outcome: GateOutcome = { result, summary: summary || DEFAULT_SUMMARY[result] };

  const detail = text(raw.detail);
  if (detail !== undefined) outcome.detail = capText(detail, limits.detailChars).text;
  const reproduce = text(raw.reproduce);
  if (reproduce !== undefined) outcome.reproduce = reproduce.trim();

  if (Array.isArray(raw.findings)) {
    const findings = raw.findings.flatMap((item) => findingOf(item) ?? []);
    if (findings.length > 0) outcome.findings = findings.slice(0, limits.findings);
  }
  if (Array.isArray(raw.evidence)) {
    const evidence = raw.evidence.flatMap((item) => evidenceOf(item) ?? []);
    if (evidence.length > 0) outcome.evidence = evidence;
  }
  const metrics = metricsOf(raw.metrics);
  if (metrics) outcome.metrics = metrics;
  if (raw.flaky === true) outcome.flaky = true;

  // A pass has nothing to fingerprint.
  const fingerprint = text(raw.fingerprint);
  if (fingerprint !== undefined && result !== "pass") outcome.fingerprint = fingerprint;

  if (isRecord(raw.judge)) {
    const model = text(raw.judge.model);
    if (model !== undefined) {
      const confidence = raw.judge.confidence;
      outcome.judge =
        typeof confidence === "number" && Number.isFinite(confidence)
          ? { model, confidence: Math.min(1, Math.max(0, confidence)) }
          : { model };
    }
  }
  if (typeof raw.costUsd === "number" && Number.isFinite(raw.costUsd) && raw.costUsd >= 0) {
    outcome.costUsd = raw.costUsd;
  }
  return outcome;
}

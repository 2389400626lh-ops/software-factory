import { requestDigest } from "@agentrail/core";
import { type CassetteStore, cassetteKey, type ReplayCall, type Variant } from "./cassette.ts";
import { gates, loadCaseManifest, outcome, type ReplayCase, record } from "./manifest.ts";

export interface ReplayPlan {
  /** Pins model, profile, prompt, tools and effective configuration for this variant. */
  configDigest: string;
  /** In execution order. The final response contains {gates, decision}. */
  calls: Readonly<Record<string, readonly ReplayCall[]>>;
}

function runCase(c: ReplayCase, variant: Variant, plan: ReplayPlan, store: CassetteStore) {
  const calls = Object.hasOwn(plan.calls, c.id) ? plan.calls[c.id] : undefined;
  if (!calls?.length)
    return {
      ok: false as const,
      error: { code: "missing-call-plan" as const, variant, caseId: c.id },
    };
  let previous: string | null = null;
  let final: unknown;
  for (const [index, call] of calls.entries()) {
    const key = cassetteKey({
      variant,
      caseId: c.id,
      baseSnapshot: c.baseSnapshot,
      configDigest: plan.configDigest,
      previous,
      call,
    });
    if (key === null)
      return {
        ok: false as const,
        error: { code: "invalid-request" as const, variant, caseId: c.id, index },
      };
    const hit = store.lookup(key);
    if (!hit.ok)
      return {
        ok: false as const,
        error: { code: "missing-cassette" as const, variant, caseId: c.id, index, key },
      };
    previous = requestDigest({ key, response: hit.response });
    final = hit.response;
  }
  const actualGates = record(final) ? final.gates : null;
  const decision = record(final) ? final.decision : null;
  if (
    !gates(actualGates) ||
    !outcome(decision) ||
    !Object.keys(c.expectedGates).every((k) => Object.hasOwn(actualGates, k))
  ) {
    return { ok: true as const, transcript: previous, score: null };
  }
  // One point per matching expected gate and one for agreement with independent review.
  let score = Number(decision === c.humanOutcome);
  for (const [gate, expected] of Object.entries(c.expectedGates))
    score += Number(actualGates[gate] === expected);
  return { ok: true as const, transcript: previous, score };
}

type Row = {
  split: ReplayCase["split"];
  caseId: string;
  possible: number;
  baseline: number | null;
  candidate: number | null;
  baselineTranscript: string | null;
  candidateTranscript: string | null;
  delta: number | null;
};

function passFail(passed: number, paired: number) {
  // Exact rates share this denominator. 0/0 denotes an undefined rate.
  return { pass: passed, fail: paired - passed, denominator: paired };
}

function scores(rows: Row[]) {
  let paired = 0;
  let baselinePass = 0;
  let candidatePass = 0;
  let baselineMissing = 0;
  let candidateMissing = 0;
  let deltaPoints = 0;
  let possiblePoints = 0;
  for (const row of rows) {
    baselineMissing += Number(row.baseline === null);
    candidateMissing += Number(row.candidate === null);
    if (row.delta === null) continue;
    paired++;
    baselinePass += Number(row.baseline === row.possible);
    candidatePass += Number(row.candidate === row.possible);
    deltaPoints += row.delta;
    possiblePoints += row.possible;
  }
  return {
    coverage: {
      total: rows.length,
      paired,
      excluded: rows.length - paired,
      baselineMissing,
      candidateMissing,
    },
    pairedScores: {
      deltaPoints,
      possiblePoints,
      baseline: passFail(baselinePass, paired),
      candidate: passFail(candidatePass, paired),
    },
  };
}

export function runReplay(input: {
  manifestJson: string;
  manifestDigest: string;
  baseline: ReplayPlan;
  candidate: ReplayPlan;
  store: CassetteStore;
}) {
  const loaded = loadCaseManifest(input.manifestJson, input.manifestDigest);
  if (!loaded.ok) return loaded;
  const rows: Row[] = [];
  let reviewMeasured = 0;
  let reviewMs = 0n;
  for (const c of loaded.manifest.cases) {
    const baseline = runCase(c, "baseline", input.baseline, input.store);
    if (!baseline.ok) return baseline;
    const candidate = runCase(c, "candidate", input.candidate, input.store);
    if (!candidate.ok) return candidate;
    const possible = Object.keys(c.expectedGates).length + 1;
    const delta =
      candidate.score !== null && baseline.score !== null ? candidate.score - baseline.score : null;
    if (c.humanReviewMs !== undefined) {
      reviewMs += BigInt(c.humanReviewMs);
      reviewMeasured++;
    }
    rows.push({
      caseId: c.id,
      split: c.split,
      possible,
      baseline: baseline.score,
      candidate: candidate.score,
      baselineTranscript: baseline.transcript,
      candidateTranscript: candidate.transcript,
      delta,
    });
  }
  const report = {
    version: 1 as const,
    manifestDigest: loaded.manifestDigest,
    baselineConfig: input.baseline.configDigest,
    candidateConfig: input.candidate.configDigest,
    rows,
    ...scores(rows),
    splits: {
      test: scores(rows.filter((r) => r.split === "test")),
      holdout: scores(rows.filter((r) => r.split === "holdout")),
    },
    humanReviewMs: {
      measured: reviewMeasured,
      missing: rows.length - reviewMeasured,
      total: reviewMeasured ? String(reviewMs) : null,
    },
  };
  return { ok: true as const, report, reportDigest: requestDigest(report) };
}

import { digestOfSync } from "@agentrail/gates";

export type CalibrationKey = {
  tenantId: string;
  teamId: string;
  artifactHash: string;
  rubricVersion: string;
};

export type CalibrationSeries = Omit<CalibrationKey, "artifactHash"> & {
  workflow: string;
  model: string;
  threshold: number;
};

/** A stored judgment. The disposition reflects the configured threshold and gate policy. */
export type CalibrationJudgment = CalibrationSeries &
  Pick<CalibrationKey, "artifactHash"> & {
    evidenceRef: string;
    score: number | null;
    disposition: "pass" | "fail" | "abstain";
  };

/** A disposition from an independently recorded human review or outcome. Fail means requires changes. */
export type CalibrationLabel = CalibrationKey & {
  evidenceRef: string;
  source: "human" | "outcome";
  disposition: "pass" | "fail";
};

export type CalibrationCase = {
  judgment: CalibrationJudgment;
  label: CalibrationLabel | null;
};

export function keyOf({ tenantId, teamId, artifactHash, rubricVersion }: CalibrationKey): string {
  return JSON.stringify([tenantId, teamId, artifactHash, rubricVersion]);
}

/** Join independently sourced labels by the full key. A conflicting matched key requires resolution. */
export function joinCalibrationEvidence(
  judgments: readonly CalibrationJudgment[],
  labels: readonly CalibrationLabel[],
):
  | { ok: true; cases: CalibrationCase[] }
  | { ok: false; error: "conflicting_labels" | "duplicate_judgment"; key: string } {
  const byKey = new Map<string, CalibrationLabel | null>();
  for (const label of labels) {
    const key = keyOf(label);
    const existing = byKey.get(key);
    if (existing === null) continue;
    if (existing && existing.disposition !== label.disposition) {
      byKey.set(key, null);
      continue;
    }
    // Pick the same witness on replay when multiple independent labels agree.
    if (
      !existing ||
      label.evidenceRef < existing.evidenceRef ||
      (label.evidenceRef === existing.evidenceRef && label.source < existing.source)
    ) {
      byKey.set(key, label);
    }
  }

  const cases: CalibrationCase[] = [];
  const seen = new Set<string>();
  for (const judgment of judgments) {
    const key = keyOf(judgment);
    const identity = JSON.stringify([key, judgment.evidenceRef]);
    if (seen.has(identity)) return { ok: false, error: "duplicate_judgment", key };
    seen.add(identity);
    const label = byKey.get(key);
    if (label === null) return { ok: false, error: "conflicting_labels", key };
    cases.push({ judgment, label: label ?? null });
  }
  return { ok: true, cases };
}

export type CalibrationSampling = {
  sampleRate: number;
  /** Persist with the review batch to reproduce routine selection. */
  seed: string;
};

export type CalibrationQueueEntry = {
  case: CalibrationCase;
  routineSample: boolean;
  dispute: "abstention" | "disagreement" | null;
};

/** A case can belong to both cohorts while requiring only one human review. */
export function buildCalibrationQueue(
  cases: readonly CalibrationCase[],
  { sampleRate, seed }: CalibrationSampling,
): CalibrationQueueEntry[] {
  if (!Number.isFinite(sampleRate) || sampleRate < 0 || sampleRate > 1) {
    throw new RangeError("sampleRate must be between 0 and 1");
  }

  const queue: CalibrationQueueEntry[] = [];
  for (const row of cases) {
    const { judgment, label } = row;
    const dispute =
      judgment.disposition === "abstain"
        ? "abstention"
        : label && judgment.disposition !== label.disposition
          ? "disagreement"
          : null;

    // Use 52 bits of the seeded hash for an exactly representable draw in [0, 1).
    // The draw depends only on the judgment's identity, so later labels cannot bias the sample.
    const digest = digestOfSync([seed, keyOf(judgment), judgment.evidenceRef]);
    const draw = Number.parseInt(digest.slice(7, 20), 16) / 2 ** 52;
    const routineSample = draw < sampleRate;
    if (routineSample || dispute) queue.push({ case: row, routineSample, dispute });
  }
  return queue;
}

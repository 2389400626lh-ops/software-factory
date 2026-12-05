import type { CalibrationView } from "@agentrail/contracts";
import { canonicalJson, digestOfSync } from "@agentrail/gates";
import { type CalibrationCase, type CalibrationSeries, keyOf } from "./evidence.ts";
import { type CalibrationMetrics, calculateCalibrationMetrics } from "./metrics.ts";

export {
  buildCalibrationQueue,
  type CalibrationCase,
  type CalibrationJudgment,
  type CalibrationKey,
  type CalibrationLabel,
  type CalibrationQueueEntry,
  type CalibrationSampling,
  type CalibrationSeries,
  joinCalibrationEvidence,
} from "./evidence.ts";
export {
  type CalibrationMetrics,
  type CalibrationRatio,
  calculateCalibrationMetrics,
} from "./metrics.ts";

/** Build a judge.calibration_recorded payload from one already selected cohort and series. */
export function recordCalibration(
  series: CalibrationSeries,
  cohort: CalibrationView["cohort"],
  cases: readonly CalibrationCase[],
):
  | { ok: true; payload: CalibrationView; metrics: CalibrationMetrics }
  | { ok: false; error: "mixed_series" | "duplicate_judgment" | "mismatched_label" } {
  const seen = new Set<string>();
  for (const { judgment, label } of cases) {
    const key = keyOf(judgment);
    if (label && keyOf(label) !== key) return { ok: false, error: "mismatched_label" };
    const id = JSON.stringify([key, judgment.evidenceRef]);
    if (seen.has(id)) return { ok: false, error: "duplicate_judgment" };
    seen.add(id);
  }
  const { tenantId, teamId, workflow, rubricVersion, model, threshold } = series;
  if (
    cases.some(
      ({ judgment }) =>
        judgment.tenantId !== tenantId ||
        judgment.teamId !== teamId ||
        judgment.workflow !== workflow ||
        judgment.rubricVersion !== rubricVersion ||
        judgment.model !== model ||
        judgment.threshold !== threshold,
    )
  ) {
    return { ok: false, error: "mixed_series" };
  }

  const metrics = calculateCalibrationMetrics(cases);
  const undefinedDenominators = (
    ["coverage", "classPrevalence", "precision", "recall", "kappa"] as const
  ).filter((name) => metrics[name].reason === "undefined_denominator");
  // Bind both the evidence and the series, even when the cohort is empty.
  const cohortDigest = digestOfSync([
    "judge.calibration_recorded/v1",
    [tenantId, teamId, workflow, rubricVersion, model, threshold],
    cohort,
    cases.map(canonicalJson).sort(),
  ]);
  return {
    ok: true,
    payload: {
      workflow,
      rubricVersion,
      model,
      threshold,
      cohort,
      cohortDigest,
      truePositive: metrics.tp,
      trueNegative: metrics.tn,
      falsePositive: metrics.fp,
      falseNegative: metrics.fn,
      missing: metrics.unlabeled,
      abstained: metrics.abstentions,
      caseCount: metrics.caseCount,
      classPrevalence: metrics.classPrevalence.value,
      undefinedDenominators,
    },
    metrics,
  };
}

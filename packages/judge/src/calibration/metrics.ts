import type { CalibrationCase } from "./evidence.ts";

export type CalibrationRatio =
  | { value: number; reason: null }
  | { value: null; reason: "undefined_denominator" };

export type CalibrationMetrics = {
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  caseCount: number;
  abstentions: number;
  unlabeled: number;
  /** Fraction of all cases with both a binary judgment and an independent label. */
  coverage: CalibrationRatio;
  /** Fraction of available independent labels requiring changes, including judged abstentions. */
  classPrevalence: CalibrationRatio;
  precision: CalibrationRatio;
  recall: CalibrationRatio;
  kappa: CalibrationRatio;
};

function ratio(numerator: number, denominator: number): CalibrationRatio {
  return denominator === 0
    ? { value: null, reason: "undefined_denominator" }
    : { value: numerator / denominator, reason: null };
}

/** Positive means requires changes. Missing labels and abstentions can overlap. */
export function calculateCalibrationMetrics(cases: readonly CalibrationCase[]): CalibrationMetrics {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let abstentions = 0;
  let unlabeled = 0;
  let positiveLabels = 0;
  for (const { judgment, label } of cases) {
    if (!label) unlabeled++;
    if (label?.disposition === "fail") positiveLabels++;
    if (judgment.disposition === "abstain") {
      abstentions++;
      continue;
    }
    if (!label) continue;

    if (judgment.disposition === "fail") {
      if (label.disposition === "fail") tp++;
      else fp++;
    } else if (label.disposition === "pass") {
      tn++;
    } else {
      fn++;
    }
  }

  const compared = tp + fp + tn + fn;
  // Multiply observed and chance agreement by compared² before subtracting.
  // Integer arithmetic preserves the exact zero denominator and avoids cancellation.
  const n = BigInt(compared);
  const chance = BigInt(tp + fp) * BigInt(tp + fn) + BigInt(tn + fn) * BigInt(tn + fp);
  const observed = BigInt(tp + tn) * n;
  return {
    tp,
    fp,
    tn,
    fn,
    caseCount: cases.length,
    abstentions,
    unlabeled,
    coverage: ratio(compared, cases.length),
    classPrevalence: ratio(positiveLabels, cases.length - unlabeled),
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    kappa: ratio(Number(observed - chance), Number(n * n - chance)),
  };
}

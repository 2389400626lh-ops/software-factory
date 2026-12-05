import { validateRef } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  buildCalibrationQueue,
  type CalibrationCase,
  type CalibrationJudgment,
  type CalibrationLabel,
  type CalibrationSeries,
  calculateCalibrationMetrics,
  joinCalibrationEvidence,
  recordCalibration,
} from "../src/calibration/index.ts";

const series: CalibrationSeries = {
  tenantId: "tenant-a",
  teamId: "team-a",
  workflow: "change.propose",
  rubricVersion: "rubric-v1",
  model: "test/judge-v1",
  threshold: 0.5,
};

function judgment(
  id: number,
  disposition: CalibrationJudgment["disposition"],
): CalibrationJudgment {
  return {
    ...series,
    artifactHash: `sha256:${id.toString(16).padStart(64, "0")}`,
    evidenceRef: `judge-${id}`,
    disposition,
    score: disposition === "abstain" ? null : 0.9,
  };
}

function label(
  judge: CalibrationJudgment,
  disposition: CalibrationLabel["disposition"],
): CalibrationLabel {
  return {
    tenantId: judge.tenantId,
    teamId: judge.teamId,
    artifactHash: judge.artifactHash,
    rubricVersion: judge.rubricVersion,
    evidenceRef: `human-${judge.evidenceRef}`,
    source: "human",
    disposition,
  };
}

function join(judgments: CalibrationJudgment[], labels: CalibrationLabel[]): CalibrationCase[] {
  const result = joinCalibrationEvidence(judgments, labels);
  if (!result.ok) throw new Error(result.error);
  return result.cases;
}

function cases(
  ...rows: [CalibrationJudgment["disposition"], CalibrationLabel["disposition"] | null][]
) {
  const judgments = rows.map(([disposition], i) => judgment(i + 1, disposition));
  const labels = judgments.flatMap((judge, i) => {
    const independent = rows[i]?.[1];
    return independent ? [label(judge, independent)] : [];
  });
  return join(judgments, labels);
}

const undefinedRatio = { value: null, reason: "undefined_denominator" };
const ratio = (value: number) => ({ value, reason: null });

describe("Phase 4 judge calibration", () => {
  it("computes the balanced confusion matrix and exact ratios with requires-changes positive", () => {
    const cohort = cases(
      ["fail", "fail"],
      ["fail", "fail"],
      ["fail", "fail"],
      ["pass", "fail"],
      ["pass", "pass"],
      ["pass", "pass"],
      ["fail", "pass"],
      ["fail", "pass"],
    );
    expect(calculateCalibrationMetrics(cohort)).toEqual({
      tp: 3,
      fp: 2,
      tn: 2,
      fn: 1,
      caseCount: 8,
      abstentions: 0,
      unlabeled: 0,
      coverage: ratio(1),
      classPrevalence: ratio(0.5),
      precision: ratio(3 / 5),
      recall: ratio(3 / 4),
      kappa: ratio(1 / 4),
    });
  });

  it("derives chance agreement from both raters' margins", () => {
    const cohort = cases(
      ["fail", "fail"],
      ["fail", "fail"],
      ["fail", "pass"],
      ["pass", "fail"],
      ["pass", "fail"],
      ["pass", "pass"],
      ["pass", "pass"],
      ["pass", "pass"],
      ["pass", "pass"],
    );
    expect(calculateCalibrationMetrics(cohort).kappa).toEqual(ratio(4 / 13));
  });

  it("counts unlabeled cases and abstentions independently and measures paired coverage", () => {
    const cohort = cases(["pass", "pass"], ["fail", null], ["abstain", "fail"], ["abstain", null]);
    expect(calculateCalibrationMetrics(cohort)).toMatchObject({
      tp: 0,
      fp: 0,
      tn: 1,
      fn: 0,
      caseCount: 4,
      abstentions: 2,
      unlabeled: 2,
      coverage: ratio(1 / 4),
      classPrevalence: ratio(1 / 2),
    });
  });

  it("reports undefined kappa when both raters use only the same class", () => {
    expect(calculateCalibrationMetrics(cases(["fail", "fail"]))).toMatchObject({
      kappa: undefinedRatio,
      precision: ratio(1),
      recall: ratio(1),
    });
  });

  it("reports undefined precision with zero predicted positives", () => {
    expect(calculateCalibrationMetrics(cases(["pass", "fail"], ["pass", "pass"]))).toMatchObject({
      precision: undefinedRatio,
      recall: ratio(0),
      kappa: ratio(0),
    });
  });

  it("reports undefined recall with zero actual positives", () => {
    expect(calculateCalibrationMetrics(cases(["fail", "pass"], ["pass", "pass"]))).toMatchObject({
      recall: undefinedRatio,
      precision: ratio(0),
      kappa: ratio(0),
    });
  });

  it("reports explicitly undefined ratios for an all-abstention or empty cohort", () => {
    const abstained = calculateCalibrationMetrics(cases(["abstain", "fail"], ["abstain", null]));
    expect(abstained).toMatchObject({
      tp: 0,
      fp: 0,
      tn: 0,
      fn: 0,
      abstentions: 2,
      unlabeled: 1,
      precision: undefinedRatio,
      recall: undefinedRatio,
      kappa: undefinedRatio,
      coverage: ratio(0),
    });
    expect(calculateCalibrationMetrics([])).toMatchObject({
      precision: undefinedRatio,
      recall: undefinedRatio,
      kappa: undefinedRatio,
      coverage: undefinedRatio,
      classPrevalence: undefinedRatio,
    });
  });

  it("requires all four join fields to match an independent label", () => {
    const judge = judgment(1, "pass");
    const exact = label(judge, "fail");
    const mismatches = [
      { ...exact, tenantId: "tenant-b" },
      { ...exact, teamId: "team-b" },
      { ...exact, artifactHash: judgment(2, "pass").artifactHash },
      { ...exact, rubricVersion: "rubric-v2" },
    ];
    for (const mismatch of mismatches) {
      expect(join([judge], [mismatch])).toEqual([{ judgment: judge, label: null }]);
    }
    const outcome: CalibrationLabel = { ...exact, source: "outcome" };
    expect(join([judge], [...mismatches, outcome])).toEqual([{ judgment: judge, label: outcome }]);
  });

  it("rejects conflicting dispositions for a matching label key", () => {
    const judge = judgment(1, "pass");
    const labels = [label(judge, "pass"), { ...label(judge, "fail"), source: "outcome" as const }];
    expect(joinCalibrationEvidence([judge], labels)).toMatchObject({
      ok: false,
      error: "conflicting_labels",
    });
    expect(joinCalibrationEvidence([judge], [...labels].reverse())).toMatchObject({
      ok: false,
      error: "conflicting_labels",
    });
  });

  it("keeps one matched case when independent witnesses agree", () => {
    const judge = judgment(1, "pass");
    const human = label(judge, "pass");
    const outcome: CalibrationLabel = { ...human, evidenceRef: "outcome-1", source: "outcome" };
    expect(join([judge], [outcome, human])).toEqual([{ judgment: judge, label: human }]);
    expect(join([judge], [human, outcome])).toEqual([{ judgment: judge, label: human }]);
  });

  it("queues ordinary passes and failures plus every disagreement and abstention", () => {
    const cohort = cases(
      ["pass", "pass"],
      ["fail", "fail"],
      ["pass", "fail"],
      ["fail", "pass"],
      ["abstain", "pass"],
      ["abstain", null],
      ["pass", null],
    );
    const shape = (rate: number) =>
      buildCalibrationQueue(cohort, { sampleRate: rate, seed: "audit-1" }).map((entry) => ({
        id: entry.case.judgment.evidenceRef,
        routine: entry.routineSample,
        dispute: entry.dispute,
      }));
    expect(shape(1)).toEqual([
      { id: "judge-1", routine: true, dispute: null },
      { id: "judge-2", routine: true, dispute: null },
      { id: "judge-3", routine: true, dispute: "disagreement" },
      { id: "judge-4", routine: true, dispute: "disagreement" },
      { id: "judge-5", routine: true, dispute: "abstention" },
      { id: "judge-6", routine: true, dispute: "abstention" },
      { id: "judge-7", routine: true, dispute: null },
    ]);
    expect(shape(0)).toEqual([
      { id: "judge-3", routine: false, dispute: "disagreement" },
      { id: "judge-4", routine: false, dispute: "disagreement" },
      { id: "judge-5", routine: false, dispute: "abstention" },
      { id: "judge-6", routine: false, dispute: "abstention" },
    ]);
  });

  it("keeps routine sampling stable across evidence order and independent label arrival", () => {
    const cohort = cases(...Array.from({ length: 16 }, (): ["pass", "fail"] => ["pass", "fail"]));
    const sample = { sampleRate: 0.5, seed: "audit-1" };
    const sampled = (input: CalibrationCase[]) =>
      buildCalibrationQueue(input, sample)
        .filter((entry) => entry.routineSample)
        .map((entry) => entry.case.judgment.evidenceRef)
        .sort();
    const first = sampled(cohort);
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThan(16);
    expect(sampled(cohort.map((row) => ({ ...row, label: null })).reverse())).toEqual(first);
  });

  it("produces a schema-valid event payload reproducible from stored evidence", () => {
    const cohort = cases(["fail", "fail"], ["pass", "fail"], ["abstain", "pass"], ["pass", null]);
    const restored: CalibrationCase[] = JSON.parse(JSON.stringify([...cohort].reverse()));
    const report = recordCalibration(series, "routine", cohort);
    expect(report.ok).toBe(true);
    if (!report.ok) throw new Error(report.error);
    expect(report.payload).toEqual({
      workflow: "change.propose",
      rubricVersion: "rubric-v1",
      model: "test/judge-v1",
      threshold: 0.5,
      cohort: "routine",
      cohortDigest: "sha256:11496760210a84fb1b727fa889258316a56216dffeede129e29edff9bef17a6e",
      truePositive: 1,
      trueNegative: 0,
      falsePositive: 0,
      falseNegative: 1,
      missing: 1,
      abstained: 1,
      caseCount: 4,
      classPrevalence: 2 / 3,
      undefinedDenominators: [],
    });
    expect(
      validateRef("events.schema.json#/$defs/JudgeCalibrationRecordedPayload", report.payload).ok,
    ).toBe(true);
    expect(recordCalibration(series, "routine", restored)).toEqual(report);
    const targeted = recordCalibration(series, "targeted", cohort);
    expect(targeted.ok && targeted.payload.cohortDigest).not.toBe(report.payload.cohortDigest);
  });

  it("rejects mixed scope, workflow, model, threshold, or rubric evidence in a report", () => {
    const judge = judgment(1, "pass");
    for (const changed of [
      { tenantId: "tenant-b" },
      { teamId: "team-b" },
      { workflow: "other" },
      { rubricVersion: "rubric-v2" },
      { model: "test/judge-v2" },
      { threshold: 0.8 },
    ]) {
      expect(recordCalibration(series, "routine", join([{ ...judge, ...changed }], []))).toEqual({
        ok: false,
        error: "mixed_series",
      });
    }
  });
});

it("rejects duplicate judgments and mismatched tenants on prejoined labels", () => {
  const row = judgment(1, "pass");
  expect(joinCalibrationEvidence([row, row], [])).toMatchObject({
    ok: false,
    error: "duplicate_judgment",
  });
  const matched = { judgment: row, label: label(row, "pass") };
  expect(recordCalibration(series, "routine", [matched, matched])).toEqual({
    ok: false,
    error: "duplicate_judgment",
  });
  expect(
    recordCalibration(series, "routine", [
      { ...matched, label: { ...matched.label, tenantId: "tenant-b" } },
    ]),
  ).toEqual({ ok: false, error: "mismatched_label" });
});

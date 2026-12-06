import type { CalibrationView, RunDetailResponse } from "@agentrail/contracts";
import type { runReplay } from "@agentrail/evals";

export type ReplayReport = Extract<ReturnType<typeof runReplay>, { ok: true }> & {
  /** Verified guard outcomes from the paired recordings, if retained with the report. */
  guardRegressions?: readonly { caseId: string; guard: string }[];
};
export function replayView({ report, reportDigest, guardRegressions }: ReplayReport) {
  function scores(input: Pick<typeof report, "coverage" | "pairedScores">) {
    const { baseline, candidate, ...comparison } = input.pairedScores;
    return {
      coverage: input.coverage,
      pairedScores: {
        ...comparison,
        baseline: { ...baseline, denominator: baseline.denominator || null },
        candidate: { ...candidate, denominator: candidate.denominator || null },
      },
    };
  }
  return {
    status: report.coverage.paired ? ("available" as const) : ("insufficient_data" as const),
    baselineDigest: report.baselineConfig,
    candidateDigest: report.candidateConfig,
    caseSetDigest: report.manifestDigest,
    evidenceDigest: reportDigest,
    ...scores(report),
    splits: { test: scores(report.splits.test), holdout: scores(report.splits.holdout) },
    humanReviewMs: report.humanReviewMs,
    guardRegressions: guardRegressions?.length ?? null,
    regressedGuards: guardRegressions ?? null,
    pairedPassRegressions: report.rows.filter(
      (r) => r.baseline === r.possible && r.candidate !== null && r.candidate < r.possible,
    ).length,
    exclusions: report.rows
      .filter((r) => r.delta === null)
      .map((r) => ({
        caseId: r.caseId,
        baselineMissing: r.baseline === null,
        candidateMissing: r.candidate === null,
      })),
  };
}

export function calibrationView(source: CalibrationView) {
  const { truePositive: tp, falsePositive: fp, trueNegative: tn, falseNegative: fn } = source;
  const compared = tp + fp + tn + fn;
  const n = BigInt(compared);
  const chance = BigInt(tp + fp) * BigInt(tp + fn) + BigInt(tn + fn) * BigInt(tn + fp);
  const divide = (a: number, b: number) => (b > 0 ? a / b : null);
  const precision = divide(tp, tp + fp);
  const recall = divide(tp, tp + fn);
  const kappa = divide(Number(BigInt(tp + tn) * n - chance), Number(n * n - chance));
  // Older records do not give the overlap between abstentions and missing labels.
  const caseCount =
    source.caseCount ??
    (!source.missing || !source.abstained ? compared + source.missing + source.abstained : null);
  const coverage = caseCount === null ? null : divide(compared, caseCount);
  const classPrevalence =
    source.classPrevalence === undefined && !source.abstained
      ? divide(tp + fn, compared)
      : (source.classPrevalence ?? null);
  const fields = { coverage, classPrevalence, precision, recall, kappa };
  return {
    ...source,
    ...fields,
    status: compared ? ("available" as const) : ("insufficient_data" as const),
    caseCount,
    undefinedDenominators: Object.entries(fields).flatMap(([name, value]) =>
      value === null ? [name] : [],
    ),
  };
}

const titles: Record<string, string> = {
  perf: "Performance intervals and guards",
  sre: "Incident citations and recovery",
  devops: "Plan, policy and calendar receipts",
  pm: "Requirement traceability",
  design: "Visual, accessibility and token checks",
};

export function workflowEvidence(detail: RunDetailResponse, restricted: boolean) {
  const workflow = detail.run.workflow;
  const domain = workflow.name.split(".")[0] ?? "";
  const receipts = detail.events.flatMap((event) => {
    switch (event.type) {
      case "wait.calendar_observed":
      case "wait.completed":
      case "wait.override_granted":
        return [
          { eventId: event.id, type: event.type, at: event.occurredAt, payload: event.payload },
        ];
      default:
        return [];
    }
  });
  return {
    runId: detail.run.id,
    workflow,
    domain,
    title: titles[domain] ?? "Workflow evidence",
    restricted,
    cards: detail.evidence.map(({ evidenceHash, approving, gates, attachments }) => ({
      evidenceHash,
      approving,
      gates,
      attachments,
    })),
    artifacts: detail.artifacts?.map(({ name, type, hash }) => ({ name, type, hash })) ?? [],
    receipts: domain === "devops" ? receipts : [],
  };
}

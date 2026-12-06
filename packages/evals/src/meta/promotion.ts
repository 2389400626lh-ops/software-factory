import { requestDigest } from "@agentrail/core";
import {
  type Effector,
  type EffectRequest,
  type EffectResult,
  gitChangeHash,
} from "@agentrail/workflow";
import { digest, loadCaseManifest, record } from "../manifest.ts";
import { runReplay } from "../replay.ts";

import { metaMetrics } from "./proposal.ts";

type Input = Parameters<typeof runReplay>[0];
/** Values read from the passing no_loosening gate's evidence by the coordinator. */
export interface MetaPins {
  diff: string;
  baseline: string;
  candidate: string;
  target: Metric;
}
type Metric = (typeof metaMetrics)[number];
type Policy = { target: Metric; minCases: number; noise: number };

function measurements(response: unknown) {
  if (!record(response) || !record(response.metrics)) return null;
  const values = response.metrics;
  for (const key of metaMetrics) {
    const v = values[key];
    if (
      typeof v !== "number" ||
      !Number.isFinite(v) ||
      v < 0 ||
      ((key === "acceptance" || key === "revert_rate") && v > 1)
    )
      return null;
  }
  return values as Record<Metric, number>;
}

export interface SealedEval extends MetaPins {
  holdout: string;
  confirmation: string;
  target: Metric;
  minCases: number;
  noise: number;
}

function inspectSet(input: Input, pins: MetaPins, minCases: number) {
  if (
    input.baseline.configDigest !== pins.baseline ||
    input.candidate.configDigest !== pins.candidate
  )
    return null;
  const loaded = loadCaseManifest(input.manifestJson, input.manifestDigest);
  if (!loaded.ok || loaded.manifest.classification !== "unrestricted") return null;
  const { cases, sources } = loaded.manifest;
  if (
    cases.length < minCases ||
    !cases.every((c) => c.split === "holdout") ||
    new Set(cases.map((c) => c.baseSnapshot)).size !== cases.length
  )
    return null;
  const catalog = new Map(sources.map((s) => [s.id, s]));
  const identities = new Set<string>();
  for (const c of cases) {
    const keys = new Set([c.id, c.baseSnapshot]);
    for (const id of c.sourceIds) {
      const src = catalog.get(id);
      if (!src) return null;
      for (const key of [id, src.family, src.contentDigest]) keys.add(key);
    }
    if ([...keys].some((key) => identities.has(key))) return null;
    for (const key of keys) identities.add(key);
  }
  return {
    identities,
    allSources: new Set([
      ...identities,
      ...sources.flatMap((s) => [s.id, s.family, s.contentDigest]),
    ]),
  };
}

function evaluateSet(input: Input, { target, noise }: Policy) {
  // The final transcript hash commits to the recorded measurements as well as the
  // decision. Accept observations only from paired responses looked up by runReplay.
  const observed = new Map<string, ReturnType<typeof measurements>>();
  const replay = runReplay({
    ...input,
    store: {
      lookup(key) {
        const hit = input.store.lookup(key);
        if (hit.ok)
          observed.set(requestDigest({ key, response: hit.response }), measurements(hit.response));
        return hit;
      },
    },
  });

  // Every expected guard and the independent decision must match, even on a row
  // where a gain on another metric could have hidden a newly failing guard.
  if (
    !replay.ok ||
    replay.report.coverage.paired !== replay.report.rows.length ||
    replay.report.rows.some((r) => r.candidate !== r.possible)
  )
    return null;
  let improvement = 0;
  for (const row of replay.report.rows) {
    const before = observed.get(row.baselineTranscript ?? ""),
      after = observed.get(row.candidateTranscript ?? "");
    if (!before || !after) return null;
    for (const key of metaMetrics) {
      const gain = key === "acceptance" ? after[key] - before[key] : before[key] - after[key];
      if (gain < 0) return null;
      if (key === target) improvement += gain;
    }
  }
  if (!Number.isFinite(improvement) || improvement / replay.report.rows.length <= noise)
    return null;
  return replay.reportDigest;
}

/** The caller supplies independently frozen manifest pins from the verifier, including
 * a previously unopened confirmation corpus. Both must pass the same policy. */
export async function sealMetaReplay(
  pins: MetaPins,
  holdout: Input,
  confirmation: Input,
  policy: Policy,
  reserveConfirmation: (
    identities: ReadonlySet<string>,
    exposed: ReadonlySet<string>,
  ) => Promise<boolean>,
) {
  const { target, minCases, noise } = policy;
  if (
    ![pins.diff, pins.baseline, pins.candidate].every(digest) ||
    pins.baseline === pins.candidate ||
    !Number.isSafeInteger(minCases) ||
    minCases < 1 ||
    !Number.isFinite(noise) ||
    noise < 0 ||
    !metaMetrics.includes(target) ||
    pins.target !== target
  )
    return null;
  const a = inspectSet(holdout, pins, minCases),
    b = inspectSet(confirmation, pins, minCases);
  if (
    !a ||
    !b ||
    [...a.identities].some((key) => b.allSources.has(key)) ||
    [...b.identities].some((key) => a.allSources.has(key))
  )
    return null;
  // Reserve before opening either corpus. Even a failed first replay makes those
  // cases ineligible as fresh confirmation in a later tuning round.
  if (!(await reserveConfirmation(b.identities, new Set([...a.allSources, ...b.allSources]))))
    return null;
  const first = evaluateSet(holdout, policy);
  if (!first) return null;
  const fresh = evaluateSet(confirmation, policy);
  if (!fresh) return null;
  const report: SealedEval = {
    ...pins,
    holdout: first,
    confirmation: fresh,
    target,
    minCases,
    noise,
  };
  return { report, digest: requestDigest(report) };
}

export interface MergeReview {
  kind: "human" | "earned-auto";
  actor: string;
  decision: "approve" | "reject";
  diff: string;
  evalDigest: string;
}
export interface MergeAuthority {
  /** Load from verified gate evidence and approval events at the current base/head.
   * owners are stable user IDs resolved from base CODEOWNERS for the factory path.
   * excluded includes the proposer, requester, run initiator, contributors and last pusher. */
  /** Persist the landing in the same rollout scope used by new-run admission. */
  activate(request: EffectRequest, pins: MetaPins, evalDigest: string): Promise<boolean>;
  current(request: EffectRequest): Promise<{
    approvalId: string;
    pins: MetaPins;
    sealed: SealedEval;
    review: MergeReview;
    owners: readonly string[];
    proposer: string;
    excluded: readonly string[];
  } | null>;
}

const denied: EffectResult = {
  ok: false,
  retryable: false,
  error: {
    code: "meta_approval_required",
    message: "Factory owner approval must bind this diff and sealed evaluation.",
  },
};

/** Register on the meta.improve merge dispatch only. The underlying approved
 * merge effector retains its retry semantics and live base/head checks. */
export function createMetaMergeEffector(authority: MergeAuthority, merge: Effector): Effector {
  if (
    merge.name !== "github.merge_pull_request" ||
    !merge.requiresApproval ||
    merge.guarantee !== "idempotent"
  )
    throw Error("Expected approved idempotent merge effector");
  return {
    name: merge.name,
    requiresApproval: true,
    guarantee: "idempotent",
    async apply(request, signal) {
      const { change, approval } = request;
      if (
        signal.aborted ||
        request.effect !== merge.name ||
        !approval?.approvalId ||
        change?.name !== "proposal" ||
        change.type !== "git/change"
      )
        return denied;
      const current = await authority.current(request).catch(() => null);
      if (!current || current.approvalId !== approval.approvalId) return denied;
      const { pins, sealed, review, owners, proposer, excluded } = current;
      const evalDigest = requestDigest(sealed);
      if (
        ![pins.diff, pins.baseline, pins.candidate, sealed.holdout, sealed.confirmation].every(
          digest,
        ) ||
        pins.diff !== change.hash ||
        pins.diff !== gitChangeHash(change.git) ||
        approval.bindsTo.length !== 2 ||
        !approval.bindsTo.some((b) => b.name === "proposal" && b.hash === pins.diff) ||
        !approval.bindsTo.some((b) => b.name === "eval_report" && b.hash === evalDigest) ||
        pins.baseline === pins.candidate ||
        sealed.holdout === sealed.confirmation ||
        pins.diff !== sealed.diff ||
        pins.candidate !== sealed.candidate ||
        pins.target !== sealed.target ||
        pins.baseline !== sealed.baseline ||
        review.kind !== "human" ||
        review.decision !== "approve" ||
        !review.actor ||
        !owners.includes(review.actor) ||
        !proposer ||
        review.actor === proposer ||
        excluded.includes(review.actor) ||
        review.diff !== pins.diff ||
        review.evalDigest !== evalDigest
      )
        return denied;
      const outcome = await merge.apply(request, signal);
      if (!outcome.ok || outcome.result.status !== "merged") return outcome;
      if (!(await authority.activate(request, pins, evalDigest).catch(() => false)))
        return {
          ok: false,
          retryable: true,
          error: {
            code: "meta_pin_pending",
            message: "Merged change awaits configuration pin reconciliation",
          },
        };
      return { ...outcome, result: { ...outcome.result, metaPin: { ...pins, evalDigest } } };
    },
  };
}

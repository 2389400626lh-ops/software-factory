/**
 * Derives ledger entries from the projection state. The outcome rules are in the README
 * ("How outcomes are derived"); `outcomeOf` is their single implementation.
 */

import type {
  ChangeSource,
  LedgerEntry,
  LedgerGate,
  LedgerOutcome,
  LedgerProvenance,
} from "@agentrail/contracts";
import { type Classifier, classifyTask } from "./classify.ts";
import { mergeEntries } from "./merge.ts";
import { type LedgerState, type Marker, own, type RunFacts, type WorkItemFacts } from "./state.ts";

export type LedgerOptions = {
  /** How to classify the kind of task. Defaults to `classifyTask`. */
  readonly classify?: Classifier;
  /**
   * Where these entries come from. Defaults to `{ kind: "coordinator" }`. A `factory gate run`
   * inside GitHub Actions passes `kind: "github_action"` with the repo and workflow run id. The
   * node is always the node that recorded the run.
   */
  readonly provenance?: Omit<LedgerProvenance, "node">;
};

const iso = (ms: number): string => new Date(ms).toISOString();
/** Micro-dollar precision, so float noise from summing never reaches a file. */
const usd = (value: number): number => Math.round(value * 1e6) / 1e6;

/** The entry id for a run: 'le_' plus the run id without 'r_'. */
export const entryIdFor = (runId: string): string => `le_${runId.replace(/^r_/, "")}`;

/** True once a run has something to record: a final status, a resolution, or a finished verification. */
export function isFinished(run: RunFacts): boolean {
  return (
    run.final !== undefined ||
    run.resolution !== undefined ||
    run.revert !== undefined ||
    (run.verifyOnly && run.lastPassCompletedMs !== undefined)
  );
}

/** Every entry the state yields, local runs merged with imported entries, sorted by id. */
export function entriesOf(state: LedgerState, options: LedgerOptions = {}): LedgerEntry[] {
  const local: LedgerEntry[] = [];
  for (const run of Object.values(state.runs)) {
    if (isFinished(run)) {
      local.push(entryFor(run, own(state.workItems, run.workItemId), options));
    }
  }
  return mergeEntries(Object.values(state.imported), local);
}

/** Artifact hashes resolved through clean-rebase aliases. */
function canonicalHash(run: RunFacts, hash: string): string {
  let current = hash;
  const seen = new Set<string>();
  for (let next = own(run.aliases, current); next !== undefined; next = own(run.aliases, current)) {
    if (seen.has(current)) break;
    seen.add(current);
    current = next;
  }
  return current;
}

/**
 * The artifact a merge landed, and whether it is one this run can vouch for. A merge reports its
 * head commit and, when the observer computed it, the artifact hash. When the run recorded the
 * commits of its git artifacts, the head commit decides: a head no recorded artifact had is a
 * version nobody verified (P1-R1a LED-02), and so is a hash whose recorded commit is not the
 * head. Without recorded commits only the hash can be compared, as before.
 */
function mergedArtifact(
  run: RunFacts,
  known: ReadonlySet<string>,
): { hash?: string; unverified: boolean } {
  const resolution = run.resolution;
  if (resolution?.kind !== "merged") return { unverified: false };
  const commits = run.commits ?? {};
  const head = resolution.headSha;
  const hash = resolution.hash;
  if (head === undefined || Object.keys(commits).length === 0) {
    return hash === undefined ? { unverified: false } : { hash, unverified: false };
  }
  if (hash !== undefined) {
    const commit = own(commits, hash);
    return { hash, unverified: commit !== undefined && commit !== head };
  }
  const atHead = Object.keys(commits).filter((h) => own(commits, h) === head);
  if (atHead.length === 0) return { unverified: true };
  const vouched = atHead.find((h) => known.has(canonicalHash(run, h)));
  return { hash: vouched ?? (atHead[atHead.length - 1] as string), unverified: false };
}

/**
 * Edits after the first satisfied version: per stage, distinct artifact versions seen after it
 * (rebases that carried approval over are the same version); a merged or applied version no pass
 * saw (a merge at a head commit no recorded artifact had counts too); and approvers' 'edit'
 * decisions.
 */
export function editsOf(run: RunFacts): number {
  let edits = run.approval.edits;
  const known = new Set<string>();
  let anyPassed = false;
  let lastSeen: string | undefined;
  for (const versions of Object.values(run.versions)) {
    const hashes = versions.hashes.map((h) => canonicalHash(run, h));
    lastSeen = hashes[hashes.length - 1] ?? lastSeen;
    if (versions.passed === undefined) {
      continue;
    }
    anyPassed = true;
    const passed = canonicalHash(run, versions.passed);
    known.add(passed);
    const after = new Set(hashes.slice(hashes.indexOf(passed) + 1).filter((h) => h !== passed));
    for (const h of after) known.add(h);
    edits += after.size;
  }
  const merged = mergedArtifact(run, known);
  if (merged.unverified) {
    return edits + 1;
  }
  const finalHash = run.resolution?.kind === "merged" ? merged.hash : run.applied?.hash;
  if (finalHash !== undefined) {
    const final = canonicalHash(run, finalHash);
    if (anyPassed ? !known.has(final) : lastSeen !== undefined && final !== lastSeen) {
      edits += 1;
    }
  }
  return edits;
}

function decidedBy(run: RunFacts): LedgerOutcome["decidedBy"] {
  if (run.approval.auto) return "auto";
  if (run.approval.human) return "human";
  if (run.resolution) {
    // A forge merge or close with no author recorded was almost always a person's.
    const kind = run.resolution.by?.kind;
    return kind === undefined || kind === "user" || kind === "team" ? "human" : "none";
  }
  return "none";
}

/** The outcome rules, in priority order. */
export function outcomeOf(run: RunFacts): LedgerOutcome {
  const edits = editsOf(run);
  const common = { edits, decidedBy: decidedBy(run) };
  const acceptedAs = edits === 0 ? "accepted_untouched" : "accepted_after_edits";
  const at = (marker: Marker) => ({
    eventId: marker.eventId,
    determinedAt: iso(marker.ms),
  });
  const wasAccepted =
    run.resolution?.kind === "merged" ||
    run.applied !== undefined ||
    run.final?.status === "succeeded" ||
    run.final?.status === "rolled_back";

  if (run.revert) {
    return {
      value: "reverted",
      basis: "change_reverted",
      ...at(run.revert),
      ...(wasAccepted ? { acceptedAs } : {}),
      ...common,
    } as LedgerOutcome;
  }
  if (run.resolution) {
    return run.resolution.kind === "merged"
      ? { value: acceptedAs, basis: "change_merged", ...at(run.resolution), ...common }
      : {
          value: "rejected",
          basis: "change_closed",
          ...at(run.resolution),
          reason: "change_closed",
          ...common,
        };
  }
  const final = run.final;
  if (!final) {
    return { value: "pending", basis: "none", ...common };
  }
  switch (final.status) {
    case "succeeded":
      if (run.applied) {
        return { value: acceptedAs, basis: "effect_applied", ...at(run.applied), ...common };
      }
      return {
        value: acceptedAs,
        basis: run.approval.human || run.approval.auto ? "approval" : "run_status",
        ...at(final),
        reason: final.reason ?? final.status,
        ...common,
      };
    case "rolled_back":
      return {
        value: "reverted",
        basis: "run_status",
        ...at(final),
        reason: final.reason ?? final.status,
        acceptedAs,
        ...common,
      };
    case "rejected":
      return run.approval.rejected
        ? {
            value: "rejected",
            basis: "approval",
            ...at(run.approval.rejected),
            reason: "approval_rejected",
            ...common,
          }
        : {
            value: "rejected",
            basis: "run_status",
            ...at(final),
            reason: final.reason ?? final.status,
            ...common,
          };
    default:
      // A change the effector applied stays applied, whatever happened after (a live gate that
      // failed and a revert that was closed, then a cancel): accepted, until a revert says not.
      if (run.applied) {
        return { value: acceptedAs, basis: "effect_applied", ...at(run.applied), ...common };
      }
      // failed, expired, canceled, no_op: the run ended without a decision on its result.
      return {
        value: "abandoned",
        basis: "run_status",
        ...at(final),
        reason: final.status,
        ...common,
      };
  }
}

function sourceOf(run: RunFacts, workItem: WorkItemFacts | undefined): ChangeSource {
  const harness = run.harnesses[0];
  if (harness !== undefined) {
    return { kind: "harness", harness, models: [...run.models].sort() };
  }
  const requester = workItem?.requester;
  if (run.verifyOnly && requester) {
    if (requester.kind === "bot") return { kind: "bot", login: requester.id };
    if (requester.kind === "user") return { kind: "human", login: requester.id };
  }
  return { kind: "unknown" };
}

function gatesOf(run: RunFacts): LedgerGate[] {
  return Object.entries(run.gates)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([gate, facts]) => ({
      gate,
      kind: facts.kind as LedgerGate["kind"],
      enforcement: facts.enforcement as LedgerGate["enforcement"],
      result: facts.result as LedgerGate["result"],
      executions: facts.executions,
      failures: facts.failures,
      fingerprints: facts.fingerprints
        .map(([fingerprint, count]) => ({ fingerprint, count }))
        .sort((a, b) =>
          a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0,
        ),
      flaky: facts.flaky,
      ...(facts.flakyTests.length > 0 ? { flakyTests: [...facts.flakyTests].sort() } : {}),
    }));
}

export function entryFor(
  run: RunFacts,
  workItem: WorkItemFacts | undefined,
  options: LedgerOptions = {},
): LedgerEntry {
  const classify = options.classify ?? classifyTask;
  const outcome = outcomeOf(run);
  const updatedMs = Math.max(run.updatedMs, workItem?.updatedMs ?? 0);
  const finishedMs =
    outcome.determinedAt !== undefined ? Date.parse(outcome.determinedAt) : run.lastPassCompletedMs;
  const decidedMs = run.approval.decidedMs;
  const approvalLatencyMs =
    run.approval.requestedMs !== undefined && decidedMs !== undefined
      ? decidedMs - run.approval.requestedMs
      : run.verifyOnly && run.firstSatisfiedMs !== undefined && run.resolution
        ? run.resolution.ms - run.firstSatisfiedMs
        : undefined;
  const byModel = Object.entries(run.byModel)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([model, cost]) => ({ model, ...cost, usd: usd(cost.usd) }));
  const byStage = Object.entries(run.byStage ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([stage, cost]) => ({ stage, ...cost, usd: usd(cost.usd) }));

  return {
    id: entryIdFor(run.runId),
    version: run.events + (workItem?.events ?? 0),
    runId: run.runId,
    workItem: {
      id: run.workItemId,
      ...(workItem?.title === undefined ? {} : { title: workItem.title }),
      ...(workItem?.externalId === undefined ? {} : { externalId: workItem.externalId }),
      ...(workItem?.url === undefined ? {} : { url: workItem.url }),
      ...(workItem?.repo === undefined ? {} : { repo: workItem.repo }),
      ...(workItem && workItem.labels.length > 0 ? { labels: [...workItem.labels] } : {}),
    },
    workflow: { ...run.workflow },
    ...(run.groups === undefined ? {} : { groups: [...run.groups] }),
    taskKind: classify({
      ...(workItem?.class === undefined ? {} : { class: workItem.class }),
      labels: workItem?.labels ?? [],
    }),
    source: sourceOf(run, workItem),
    ...(run.verifyOnly ? { verifyOnly: true } : {}),
    outcome,
    gates: gatesOf(run),
    attempts: {
      agent: run.agentInstances.length,
      gatePasses: run.gatePasses,
      retries: run.retries,
    },
    cost: {
      usd: usd(run.costUsd),
      ...(run.inputTokens === undefined ? {} : { inputTokens: run.inputTokens }),
      ...(run.outputTokens === undefined ? {} : { outputTokens: run.outputTokens }),
      byModel,
    },
    ...(byStage.length === 0 ? {} : { byStage }),
    time: {
      ...(run.approval.humanReviewMs === undefined
        ? {}
        : { humanReviewMs: run.approval.humanReviewMs }),
      ...(run.activeMs === undefined ? {} : { agentActiveMs: run.activeMs }),
      wallClockMs: Math.max(0, (finishedMs ?? updatedMs) - run.createdMs),
      ...(approvalLatencyMs === undefined
        ? {}
        : { approvalLatencyMs: Math.max(0, approvalLatencyMs) }),
    },
    createdAt: iso(run.createdMs),
    ...(finishedMs === undefined ? {} : { finishedAt: iso(finishedMs) }),
    updatedAt: iso(updatedMs),
    provenance: { kind: "coordinator", ...options.provenance, node: run.node } as LedgerProvenance,
  };
}

/**
 * One fanout branch's record (P2-37): which attempt of which fanout it was, what it cost, how it
 * ended and what selection made of it. Not a `LedgerEntry` (one per run, schema-fixed): a finer
 * row beside it, for Insights on whether parallel attempts pay off.
 */
export type LedgerBranchEntry = {
  runId: string;
  /** The fanout stage's id and attempt. */
  stage: string;
  attempt: number;
  branch: string;
  partition?: string;
  /** `candidate`, `disqualified`, `failed` or `canceled`; absent while the branch runs. */
  outcome?: string;
  /** `kept`, or why selection dropped it (`not_selected`, `dominated`, …). */
  selection?: string;
  /** The strategy that selected among the branches, once it did. */
  strategy?: string;
  /** For a partitioned fanout: how the merge went. */
  integrated?: "merged" | "conflict";
  agentAttempts: number;
  usd: number;
  activeMs?: number;
  artifactHash?: string;
  disqualifiedBy?: string;
  metrics?: Record<string, number>;
};

/** Every fanout branch the state has seen, by run, fanout attempt and branch. */
export function branchEntriesOf(state: LedgerState): LedgerBranchEntry[] {
  const out: LedgerBranchEntry[] = [];
  const runs = Object.values(state.runs).sort((a, b) => a.runId.localeCompare(b.runId));
  for (const run of runs) {
    const fanouts = Object.values(run.fanouts ?? {}).sort(
      (a, b) => a.stage.localeCompare(b.stage) || a.attempt - b.attempt,
    );
    for (const f of fanouts) {
      const branches = Object.values(f.branches).sort(
        (a, b) => Number(a.branch.slice(1)) - Number(b.branch.slice(1)),
      );
      for (const b of branches)
        out.push({
          runId: run.runId,
          stage: f.stage,
          attempt: f.attempt,
          branch: b.branch,
          ...(b.partition === undefined ? {} : { partition: b.partition }),
          ...(b.outcome === undefined ? {} : { outcome: b.outcome }),
          ...(b.selection === undefined ? {} : { selection: b.selection }),
          ...(f.strategy === undefined ? {} : { strategy: f.strategy }),
          ...(f.integrated === undefined ? {} : { integrated: f.integrated }),
          agentAttempts: b.attempts,
          usd: usd(b.costUsd),
          ...(b.activeMs === undefined ? {} : { activeMs: b.activeMs }),
          ...(b.artifactHash === undefined ? {} : { artifactHash: b.artifactHash }),
          ...(b.disqualifiedBy === undefined ? {} : { disqualifiedBy: b.disqualifiedBy }),
          ...(b.metrics === undefined ? {} : { metrics: { ...b.metrics } }),
        });
    }
  }
  return out;
}

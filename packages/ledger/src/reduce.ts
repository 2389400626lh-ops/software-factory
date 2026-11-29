/**
 * The ledger reducer: folds catalog events into `LedgerState`. Pure: it never mutates its input
 * and returns the same object for an event it ignores, which is what packages/core's projection
 * store expects.
 */

import type {
  EventEnvelope,
  FactoryEvent,
  LedgerEntry,
  Principal,
  StageInstance,
} from "@agentrail/contracts";
import { entryIdFor } from "./entries.ts";
import { pickEntry } from "./merge.ts";
import {
  type BranchFacts,
  type FanoutFacts,
  type GateFacts,
  type LedgerState,
  own,
  type RunFacts,
  type StageVersions,
  type WorkItemFacts,
} from "./state.ts";
import { lookup, writeFact } from "./tables.ts";

/** The final run statuses (common.schema.json RunStatus, "the last seven are final"). */
export const FINAL_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "no_op",
  "rejected",
  "failed",
  "expired",
  "canceled",
  "rolled_back",
]);

/** The event types the ledger reads. Everything else leaves the state untouched. */
export const LEDGER_EVENT_TYPES: ReadonlySet<string> = new Set([
  "work_item.created",
  "work_item.classified",
  "run.created",
  "run.status_changed",
  "artifact.recorded",
  "stage.started",
  "stage.completed",
  "stage.retry_scheduled",
  "gate.pass_started",
  "gate.result_recorded",
  "gate.waived",
  "gate.inconclusive_resolved",
  "gate.pass_completed",
  "approval.requested",
  "approval.decided",
  "approval.auto_approved",
  "approval.satisfied",
  "approval.carried_over",
  "approval.expired",
  "approval.invalidated",
  "effect.requested",
  "effect.succeeded",
  "change.resolved",
  "change.reverted",
  "ledger.entry_imported",
  // P2-37: a fanout's branches, kept one entry each (`branchEntriesOf`).
  "fanout.started",
  "fanout.branch_completed",
  "fanout.selected",
  "fanout.integrated",
]);

export const appliesToLedger = (event: EventEnvelope): boolean =>
  LEDGER_EVENT_TYPES.has(event.type) && event.typeVersion === 1;

const epochMs = (time: string): number => {
  const ms = Date.parse(time);
  return Number.isFinite(ms) ? ms : 0;
};

/** One key per stage execution: id, attempt, loop iteration and fanout branch. */
export const stageKey = (stage: StageInstance): string =>
  `${stage.id}#${stage.attempt}#${stage.iteration ?? ""}#${stage.branch ?? ""}`;

/** The same stage in the same loop iteration and branch, any attempt. */
const stageSlot = (stage: StageInstance): string =>
  `${stage.id}#*#${stage.iteration ?? ""}#${stage.branch ?? ""}`;

const addDistinct = (list: readonly string[], value: string): string[] =>
  list.includes(value) ? (list as string[]) : [...list, value];

/**
 * Where a gate pass's artifact versions are kept: per stage id, and per fanout branch. A branch's
 * versions are its own, so a sibling's change never counts as an edit after a passing version.
 */
const versionsKey = (stage: StageInstance): string =>
  stage.branch === undefined ? stage.id : `${stage.id}#${stage.branch}`;

const fanoutKey = (stage: StageInstance): string => `${stage.id}#${stage.attempt}`;

/** A fanout's branch facts, changed by `change`; the run as it was when there is no such branch. */
function withBranch(
  run: RunFacts,
  stage: StageInstance,
  branch: string,
  change: (b: BranchFacts) => BranchFacts,
): RunFacts {
  const fanouts = run.fanouts ?? {};
  // A branch's stage instance carries its own attempt, so find the fanout that has the branch.
  const key =
    Object.keys(fanouts)
      .filter((k) => own(fanouts, k)?.stage === stage.id && own(fanouts, k)?.branches[branch])
      .sort((a, b) => (own(fanouts, b)?.attempt ?? 0) - (own(fanouts, a)?.attempt ?? 0))[0] ??
    undefined;
  const f = key === undefined ? undefined : own(fanouts, key);
  const b = f ? own(f.branches, branch) : undefined;
  if (key === undefined || !f || !b) return run;
  return {
    ...run,
    fanouts: { ...fanouts, [key]: { ...f, branches: { ...f.branches, [branch]: change(b) } } },
  };
}

function withFanout(
  run: RunFacts,
  stage: StageInstance,
  change: (f: FanoutFacts) => FanoutFacts,
): RunFacts {
  const f = own(run.fanouts ?? {}, fanoutKey(stage));
  return f ? { ...run, fanouts: { ...run.fanouts, [fanoutKey(stage)]: change(f) } } : run;
}

export function reduceLedger(state: LedgerState, envelope: EventEnvelope): LedgerState {
  return applyLedger(state, envelope, false);
}

/** The incremental index exclusively owns its tables and can write a single key in place. */
export function applyLedger(
  state: LedgerState,
  envelope: EventEnvelope,
  owned: boolean,
): LedgerState {
  if (!appliesToLedger(envelope)) {
    return state;
  }
  const event = envelope as FactoryEvent;
  const ms = epochMs(event.occurredAt);
  switch (event.type) {
    case "work_item.created": {
      const item = event.payload.workItem;
      const prev = lookup(state, "workItems", item.id);
      const next: WorkItemFacts = {
        title: item.title,
        labels: [...(item.labels ?? [])],
        events: (prev?.events ?? 0) + 1,
        updatedMs: Math.max(prev?.updatedMs ?? 0, ms),
        requester: item.requester,
        ...(item.source.externalId === undefined ? {} : { externalId: item.source.externalId }),
        ...(item.source.url === undefined ? {} : { url: item.source.url }),
        ...(item.repo === undefined ? {} : { repo: item.repo }),
        // A later classification wins over the class given at intake.
        ...(prev?.class !== undefined
          ? { class: prev.class }
          : item.class === undefined
            ? {}
            : { class: item.class }),
      };
      return writeFact(state, "workItems", item.id, next, owned);
    }
    case "work_item.classified": {
      const { workItemId, class: cls } = event.payload;
      const prev = lookup(state, "workItems", workItemId);
      const next: WorkItemFacts = {
        ...(prev ?? { labels: [] }),
        events: (prev?.events ?? 0) + 1,
        updatedMs: Math.max(prev?.updatedMs ?? 0, ms),
        ...(cls === undefined ? {} : { class: cls }),
      };
      return writeFact(state, "workItems", workItemId, next, owned);
    }
    case "run.created": {
      const p = event.payload;
      if (lookup(state, "runs", p.runId)) {
        return state;
      }
      const run: RunFacts = {
        runId: p.runId,
        workItemId: p.workItemId,
        workflow: { name: p.template.name, version: p.template.version, digest: p.template.digest },
        ...(p.groups === undefined ? {} : { groups: [...p.groups] }),
        node: event.node,
        createdMs: ms,
        updatedMs: ms,
        events: 1,
        stages: {},
        agentInstances: [],
        harnesses: [],
        models: [],
        retries: 0,
        gatePasses: 0,
        costUsd: 0,
        byModel: {},
        verifyOnly: false,
        versions: {},
        aliases: {},
        gates: {},
        approval: { human: false, auto: false, edits: 0 },
        effectHashes: {},
      };
      return writeFact(state, "runs", p.runId, run, owned);
    }
    case "approval.invalidated": {
      // Revocation changes only a pending measurement. Keep historical entry versions stable.
      const { runId, approvalId } = event.payload;
      const run = lookup(state, "runs", runId);
      if (!run || own(run.approval.windows ?? {}, approvalId) === undefined) return state;
      const windows = { ...run.approval.windows };
      delete windows[approvalId];
      return writeFact(
        state,
        "runs",
        runId,
        { ...run, approval: { ...run.approval, windows } },
        owned,
      );
    }
    case "ledger.entry_imported": {
      const entry = event.payload.entry;
      // An entry under another run's id would replace that run's entry (P1-R1a LED-01).
      if (entry.id !== entryIdFor(entry.runId)) {
        return state;
      }
      const prev = lookup(state, "imported", entry.id);
      const next: LedgerEntry = prev ? pickEntry(prev, entry) : entry;
      return next === prev ? state : writeFact(state, "imported", entry.id, next, owned);
    }
    default: {
      // artifact.recorded names its run inside the manifest; every other run event at the top.
      const runId =
        event.type === "artifact.recorded" && event.typeVersion === 1
          ? event.payload.manifest.producedBy.runId
          : (event.payload as { runId?: unknown }).runId;
      const prev = typeof runId === "string" ? lookup(state, "runs", runId) : undefined;
      if (!prev) {
        // A run whose run.created this log never saw (a partial log): nothing to attach to.
        return state;
      }
      const base: RunFacts = {
        ...prev,
        events: prev.events + 1,
        updatedMs: Math.max(prev.updatedMs, ms),
      };
      const next = reduceRun(base, event, ms);
      return writeFact(state, "runs", prev.runId, next, owned);
    }
  }
}

function reduceRun(run: RunFacts, event: FactoryEvent, ms: number): RunFacts {
  const mark = { ms, eventId: event.id };
  switch (event.type) {
    case "run.status_changed": {
      const { to, reason } = event.payload;
      if (!FINAL_STATUSES.has(to) || run.final) {
        return run;
      }
      return {
        ...run,
        final: { ...mark, status: to, ...(reason === undefined ? {} : { reason }) },
      };
    }
    case "stage.started": {
      const p = event.payload;
      if (p.kind !== "agent") {
        return run;
      }
      const info = {
        ...(p.harness === undefined ? {} : { harness: p.harness }),
        ...(p.model === undefined ? {} : { model: p.model }),
      };
      const counted =
        p.stage.branch === undefined
          ? run
          : withBranch(run, p.stage, p.stage.branch, (b) => ({ ...b, attempts: b.attempts + 1 }));
      return {
        ...counted,
        agentInstances: addDistinct(run.agentInstances, stageKey(p.stage)),
        harnesses: p.harness === undefined ? run.harnesses : addDistinct(run.harnesses, p.harness),
        models: p.model === undefined ? run.models : addDistinct(run.models, p.model),
        stages: { ...run.stages, [stageKey(p.stage)]: info, [stageSlot(p.stage)]: info },
      };
    }
    case "stage.completed": {
      const { stage, usage } = event.payload;
      const info = own(run.stages, stageKey(stage)) ?? own(run.stages, stageSlot(stage));
      const agentInstances = info
        ? addDistinct(run.agentInstances, stageKey(stage))
        : run.agentInstances;
      if (!usage) {
        return agentInstances === run.agentInstances ? run : { ...run, agentInstances };
      }
      const model = info?.model ?? "unknown";
      const prevModel = own(run.byModel, model) ?? { usd: 0 };
      // A fanout branch's spend is the run's and the stage's, and the branch's too.
      const spent =
        stage.branch === undefined
          ? run
          : withBranch(run, stage, stage.branch, (b) => ({
              ...b,
              costUsd: b.costUsd + usage.costUsd,
              ...(usage.activeMs === undefined && b.activeMs === undefined
                ? {}
                : { activeMs: (b.activeMs ?? 0) + (usage.activeMs ?? 0) }),
            }));
      const prevStage = own(run.byStage ?? {}, stage.id) ?? { usd: 0 };
      const activeMs =
        usage.activeMs === undefined && prevStage.activeMs === undefined
          ? {}
          : { activeMs: (prevStage.activeMs ?? 0) + (usage.activeMs ?? 0) };
      return {
        ...spent,
        agentInstances,
        byStage: {
          ...run.byStage,
          [stage.id]: { usd: prevStage.usd + usage.costUsd, ...activeMs },
        },
        costUsd: run.costUsd + usage.costUsd,
        ...addTokens(run, usage),
        ...(usage.activeMs === undefined ? {} : { activeMs: (run.activeMs ?? 0) + usage.activeMs }),
        byModel: {
          ...run.byModel,
          [model]: { ...addTokens(prevModel, usage), usd: prevModel.usd + usage.costUsd },
        },
      };
    }
    case "stage.retry_scheduled":
      return { ...run, retries: run.retries + 1 };
    case "gate.pass_started": {
      const p = event.payload;
      const at = versionsKey(p.stage);
      const prev = own(run.versions, at) ?? { hashes: [] };
      const versions: StageVersions = { ...prev, hashes: addDistinct(prev.hashes, p.artifactHash) };
      return {
        ...run,
        gatePasses: run.gatePasses + 1,
        verifyOnly: run.verifyOnly || p.trigger === "verify_only",
        versions: { ...run.versions, [at]: versions },
      };
    }
    case "gate.pass_completed": {
      const p = event.payload;
      const at = versionsKey(p.stage);
      const prev = own(run.versions, at) ?? { hashes: [] };
      const satisfied = p.outcome === "satisfied";
      const versions: StageVersions = {
        hashes: addDistinct(prev.hashes, p.artifactHash),
        ...(prev.passed !== undefined
          ? { passed: prev.passed }
          : satisfied
            ? { passed: p.artifactHash }
            : {}),
      };
      return {
        ...run,
        lastPassCompletedMs: Math.max(run.lastPassCompletedMs ?? 0, ms),
        ...(satisfied && run.firstSatisfiedMs === undefined ? { firstSatisfiedMs: ms } : {}),
        versions: { ...run.versions, [at]: versions },
      };
    }
    case "fanout.started": {
      const p = event.payload;
      const branches: Record<string, BranchFacts> = {};
      for (const b of p.branches)
        branches[b.branch] = {
          branch: b.branch,
          ...(b.partition === undefined ? {} : { partition: b.partition }),
          attempts: 0,
          costUsd: 0,
        };
      const facts: FanoutFacts = {
        stage: p.stage.id,
        attempt: p.stage.attempt,
        partitioned: p.branches.some((b) => b.partition !== undefined),
        branches,
      };
      return { ...run, fanouts: { ...run.fanouts, [fanoutKey(p.stage)]: facts } };
    }
    case "fanout.branch_completed": {
      const p = event.payload;
      return withBranch(run, p.stage, p.branch, (b) => ({
        ...b,
        outcome: p.outcome,
        ...(p.artifactHash === undefined ? {} : { artifactHash: p.artifactHash }),
        ...(p.disqualifiedBy === undefined ? {} : { disqualifiedBy: p.disqualifiedBy }),
        ...(p.metrics === undefined ? {} : { metrics: { ...p.metrics } }),
      }));
    }
    case "fanout.selected": {
      const p = event.payload;
      return withFanout(run, p.stage, (f) => {
        const branches = { ...f.branches };
        for (const k of p.kept) {
          const b = own(branches, k.branch);
          if (b) branches[k.branch] = { ...b, selection: "kept" };
        }
        for (const d of p.dropped) {
          const b = own(branches, d.branch);
          if (b) branches[d.branch] = { ...b, selection: d.reason };
        }
        return { ...f, strategy: p.strategy, branches };
      });
    }
    case "fanout.integrated": {
      const p = event.payload;
      return withFanout(run, p.stage, (f) => ({ ...f, integrated: p.outcome }));
    }
    case "gate.result_recorded": {
      const p = event.payload;
      const prev = own(run.gates, p.gate);
      const failed = p.result === "fail" || p.result === "error";
      let fingerprints = prev?.fingerprints ?? [];
      if (p.fingerprint !== undefined && p.result !== "pass") {
        const fp = p.fingerprint;
        fingerprints = fingerprints.some(([name]) => name === fp)
          ? fingerprints.map(([name, n]): [string, number] => [name, name === fp ? n + 1 : n])
          : [...fingerprints, [fp, 1]];
      }
      let flakyTests = prev?.flakyTests ?? [];
      if (p.flaky === true) {
        for (const finding of p.findings ?? []) {
          if (finding.test !== undefined) {
            flakyTests = addDistinct(flakyTests, finding.test);
          }
        }
      }
      const gate: GateFacts = {
        kind: p.kind,
        enforcement: p.enforcement,
        result: p.result,
        executions: (prev?.executions ?? 0) + 1,
        failures: (prev?.failures ?? 0) + (failed ? 1 : 0),
        fingerprints,
        flaky: (prev?.flaky ?? false) || p.flaky === true,
        flakyTests,
      };
      return { ...run, gates: { ...run.gates, [p.gate]: gate } };
    }
    case "gate.waived":
    case "gate.inconclusive_resolved": {
      const p = event.payload;
      const prev = own(run.gates, p.gate);
      if (!prev) {
        return run;
      }
      const result = event.type === "gate.waived" ? "waived" : event.payload.resolution;
      return { ...run, gates: { ...run.gates, [p.gate]: { ...prev, result } } };
    }
    case "approval.requested": {
      const { approvalId } = event.payload;
      return {
        ...run,
        approval: {
          ...run.approval,
          requestedMs: run.approval.requestedMs ?? ms,
          windows: { ...run.approval.windows, [approvalId]: ms },
        },
      };
    }
    case "approval.decided": {
      if (event.actor.kind !== "user") return run;
      const { decision, approvalId } = event.payload;
      const since = own(run.approval.windows ?? {}, approvalId);
      const approval = { ...run.approval };
      if (since !== undefined) {
        // Advance the cursor for quorum votes: count the wait up to each vote only once.
        approval.humanReviewMs = (approval.humanReviewMs ?? 0) + Math.max(0, ms - since);
        approval.windows = { ...approval.windows, [approvalId]: Math.max(ms, since) };
        if (decision === "request_changes" || decision === "reject")
          delete approval.windows[approvalId];
      }
      if (decision === "approve" || decision === "edit" || decision === "reject")
        approval.human = true;
      if (decision === "edit") approval.edits++;
      if (decision === "reject") {
        approval.decidedMs = ms;
        approval.rejected = mark;
      }
      return { ...run, approval };
    }
    case "approval.auto_approved":
    case "approval.satisfied":
    case "approval.expired": {
      const approval = { ...run.approval };
      if (approval.windows) {
        approval.windows = { ...approval.windows };
        delete approval.windows[event.payload.approvalId];
      }
      if (event.type === "approval.auto_approved") approval.auto = true;
      if (event.type !== "approval.expired" || event.payload.outcome === "rejected")
        approval.decidedMs = ms;
      if (event.type === "approval.expired" && event.payload.outcome === "rejected")
        approval.rejected = mark;
      return { ...run, approval };
    }
    case "approval.carried_over": {
      const { from, to } = event.payload;
      return from.hash === to.hash
        ? run
        : { ...run, aliases: { ...run.aliases, [to.hash]: from.hash } };
    }
    case "effect.requested": {
      const p = event.payload;
      if (p.kind !== "effector" || p.artifactHash === undefined) {
        return run;
      }
      return { ...run, effectHashes: { ...run.effectHashes, [p.idempotencyKey]: p.artifactHash } };
    }
    case "effect.succeeded": {
      const p = event.payload;
      // A merge that only joined the merge queue hasn't landed: the queue's merge arrives later
      // as change.resolved.
      if (p.kind !== "effector" || p.result?.status === "queued") {
        return run;
      }
      const hash = own(run.effectHashes, p.idempotencyKey);
      return { ...run, applied: { ...mark, ...(hash === undefined ? {} : { hash }) } };
    }
    case "artifact.recorded": {
      if (event.typeVersion !== 1) return run;
      const { hash, git } = event.payload.manifest;
      if (git === undefined || own(run.commits ?? {}, hash) !== undefined) {
        return run;
      }
      return { ...run, commits: { ...run.commits, [hash]: git.commit } };
    }
    case "change.resolved": {
      // The latest wins: a pull request closed and then reopened and merged ends up merged.
      const p = event.payload;
      return {
        ...run,
        resolution: {
          ...mark,
          kind: p.resolution,
          ...(p.artifactHash === undefined ? {} : { hash: p.artifactHash }),
          headSha: p.headSha,
          ...(p.by === undefined ? {} : { by: p.by as Principal }),
        },
      };
    }
    case "change.reverted":
      return run.revert ? run : { ...run, revert: mark };
    default:
      return run;
  }
}

function addTokens(
  into: { inputTokens?: number; outputTokens?: number },
  usage: { inputTokens?: number; outputTokens?: number },
): { inputTokens?: number; outputTokens?: number } {
  return {
    ...(into.inputTokens === undefined && usage.inputTokens === undefined
      ? {}
      : { inputTokens: (into.inputTokens ?? 0) + (usage.inputTokens ?? 0) }),
    ...(into.outputTokens === undefined && usage.outputTokens === undefined
      ? {}
      : { outputTokens: (into.outputTokens ?? 0) + (usage.outputTokens ?? 0) }),
  };
}

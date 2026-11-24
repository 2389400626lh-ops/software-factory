/**
 * Run events as the UI receives them, and a pure reducer that folds them into a RunDetail.
 *
 * Phase 1 delivers these over server-sent events; the fixture client emits them from a timer.
 * The reducer is deliberately the same in both: status is derived from events (§2.4), so the UI
 * never trusts an agent's own report of where it is.
 */
import { currentEvidence, quorumStatus } from "./approval.ts";
import type {
  ApprovalRecord,
  ArtifactRef,
  BlackboardNote,
  BlockedInfo,
  Candidate,
  EvidenceCard,
  FileChange,
  InterdiffSummary,
  Principal,
  RunDetail,
  RunState,
  RunSummary,
  TimelineEntry,
} from "./types.ts";

export type RunEvent =
  | { type: "run.state_changed"; runId: string; at: number; state: RunState; blocked?: BlockedInfo }
  | {
      type: "artifact.version_created";
      runId: string;
      at: number;
      artifact: ArtifactRef;
      files?: FileChange[];
      interdiff?: InterdiffSummary;
      by: string;
    }
  | { type: "gate.result"; runId: string; at: number; card: EvidenceCard }
  | { type: "approval.recorded"; runId: string; at: number; approval: ApprovalRecord }
  | { type: "question.answered"; runId: string; at: number; by: string; answer: string }
  | { type: "fanout.candidate_updated"; runId: string; at: number; candidate: Candidate }
  | { type: "blackboard.noted"; runId: string; at: number; note: BlackboardNote }
  | { type: "cost.updated"; runId: string; at: number; costUsd: number; agentMinutes: number }
  /** A person opened the diff of one artifact version; medium and high friction depend on it */
  | { type: "artifact.viewed"; runId: string; at: number; by: string; artifactHash: string }
  | { type: "timeline.appended"; runId: string; at: number; entry: TimelineEntry };

export type ReduceContext = {
  people: ReadonlyMap<string, Pick<Principal, "id" | "kind" | "name">>;
};

/** Gate counts for the current artifact version, as list rows show them ("gates 6/7 · 1 advisory"). */
export function summarizeGates(
  evidence: readonly EvidenceCard[],
  hash: string | undefined,
): RunSummary["gates"] {
  if (hash === undefined) return { passed: 0, total: 0, advisoryFindings: 0, failing: 0 };
  const current = currentEvidence(evidence, hash).filter((e) => e.enforcement !== "shadow");
  let passed = 0;
  let advisoryFindings = 0;
  let failing = 0;
  for (const e of current) {
    const ok = e.result === "pass" || e.result === "waived";
    if (ok) passed++;
    if (e.enforcement === "advisory") {
      if (!ok && e.result !== "pending" && e.result !== "running") advisoryFindings++;
      else if (ok && (e.findings?.length ?? 0) > 0) advisoryFindings++;
    } else if (e.result === "fail" || e.result === "error") failing++;
  }
  return { passed, total: current.length, advisoryFindings, failing };
}

const nameOf = (ctx: ReduceContext, id: string) => ctx.people.get(id)?.name ?? id;

function entry(run: RunDetail, at: number, e: Omit<TimelineEntry, "id" | "at">): TimelineEntry {
  return { id: `${run.id}:t${run.timeline.length + 1}`, at, ...e };
}

export function applyRunEvent(run: RunDetail, event: RunEvent, ctx: ReduceContext): RunDetail {
  if (event.runId !== run.id) return run;
  const at = event.at;
  switch (event.type) {
    case "run.state_changed": {
      const next: RunDetail = { ...run, state: event.state, updatedAt: at };
      if (event.state === "blocked") next.blocked = event.blocked;
      else delete next.blocked;
      next.timeline = [
        ...run.timeline,
        entry(run, at, {
          kind: "system",
          actor: "coordinator",
          text: `Run is ${event.state.replace(/_/g, " ")}${event.blocked ? `: ${event.blocked.reason}` : ""}`,
          event: event.type,
        }),
      ];
      return next;
    }
    case "artifact.version_created": {
      const previous = run.artifact;
      // Every gate runs again on the new version; earlier results stop counting (§5.5)
      const gatesForNew: EvidenceCard[] = previous
        ? currentEvidence(run.evidence, previous.hash).map((e) => ({
            gate: e.gate,
            kind: e.kind,
            enforcement: e.enforcement,
            result: "pending" as const,
            summary: "queued for the new version",
            artifactHash: event.artifact.hash,
          }))
        : [];
      const evidence = [...run.evidence, ...gatesForNew];
      const timeline = [
        ...run.timeline,
        entry(run, at, {
          kind: "agent",
          actor: nameOf(ctx, event.by),
          text: `New artifact version ${event.artifact.version} (${short(event.artifact.hash)})`,
          detail: event.interdiff
            ? `+${event.interdiff.added} −${event.interdiff.removed} in ${event.interdiff.files} file(s): ${event.interdiff.why}`
            : undefined,
          event: event.type,
        }),
      ];
      return {
        ...run,
        artifact: event.artifact,
        artifactHash: event.artifact.hash,
        files: event.files ?? run.files,
        interdiff: event.interdiff ?? run.interdiff,
        lastPusherId: event.by,
        evidence,
        gates: summarizeGates(evidence, event.artifact.hash),
        state: "verifying",
        updatedAt: at,
        timeline,
      };
    }
    case "gate.result": {
      const c = event.card;
      const evidence = run.evidence.some(
        (e) => e.gate === c.gate && e.artifactHash === c.artifactHash,
      )
        ? run.evidence.map((e) => (e.gate === c.gate && e.artifactHash === c.artifactHash ? c : e))
        : [...run.evidence, c];
      const gates = summarizeGates(evidence, run.artifact?.hash);
      const allDone = run.artifact
        ? currentEvidence(evidence, run.artifact.hash).every(
            (e) => e.result !== "pending" && e.result !== "running",
          )
        : false;
      const state: RunState =
        run.state === "verifying" && allDone
          ? gates.failing > 0
            ? "running"
            : "awaiting_approval"
          : run.state;
      return {
        ...run,
        evidence,
        gates,
        state,
        updatedAt: at,
        timeline: [
          ...run.timeline,
          entry(run, at, {
            kind: "gate",
            actor: "verifier",
            text: `${c.gate}: ${c.result}`,
            detail: c.summary,
            event: event.type,
          }),
        ],
      };
    }
    case "approval.recorded": {
      const a = event.approval;
      const approvals = [...run.approvals, a];
      let state = run.state;
      if (a.decision === "reject") state = "rejected";
      else if (a.decision === "request_changes") state = "running";
      else if (run.policy && run.artifact) {
        const q = quorumStatus(run, run.policy, approvals, run.artifact, ctx.people);
        if (q.complete) state = "approved";
      }
      const verb =
        a.decision === "approve"
          ? "approved"
          : a.decision === "reject"
            ? "rejected"
            : "requested changes on";
      return {
        ...run,
        approvals,
        state,
        updatedAt: at,
        timeline: [
          ...run.timeline,
          entry(run, at, {
            kind: "approval",
            actor: nameOf(ctx, a.approverId),
            text: `${verb} ${short(a.artifactHash)}`,
            detail: a.reason,
            event: event.type,
          }),
        ],
      };
    }
    case "question.answered": {
      const next: RunDetail = {
        ...run,
        state: run.state === "awaiting_input" ? "running" : run.state,
        updatedAt: at,
        timeline: [
          ...run.timeline,
          entry(run, at, {
            kind: "human",
            actor: nameOf(ctx, event.by),
            text: "answered the question",
            detail: event.answer,
            event: event.type,
          }),
        ],
      };
      delete next.question;
      return next;
    }
    case "fanout.candidate_updated": {
      if (!run.fanout) return run;
      const c = event.candidate;
      const exists = run.fanout.candidates.some((x) => x.id === c.id);
      const candidates = exists
        ? run.fanout.candidates.map((x) => (x.id === c.id ? c : x))
        : [...run.fanout.candidates, c];
      return { ...run, fanout: { ...run.fanout, candidates }, updatedAt: at };
    }
    case "blackboard.noted": {
      if (!run.fanout) return run;
      return {
        ...run,
        fanout: { ...run.fanout, blackboard: [...run.fanout.blackboard, event.note] },
        updatedAt: at,
      };
    }
    case "artifact.viewed":
      return {
        ...run,
        timeline: [
          ...run.timeline,
          entry(run, at, {
            kind: "human",
            actor: nameOf(ctx, event.by),
            text: `opened the diff of ${short(event.artifactHash)}`,
            event: event.type,
          }),
        ],
      };
    case "cost.updated":
      return { ...run, costUsd: event.costUsd, agentMinutes: event.agentMinutes, updatedAt: at };
    case "timeline.appended":
      return { ...run, timeline: [...run.timeline, event.entry], updatedAt: at };
  }
}

/** sha256:a3f9…0e1c */
export function short(hash: string): string {
  const [algo, hex] = hash.includes(":") ? (hash.split(":") as [string, string]) : ["", hash];
  const body = hex.length > 10 ? `${hex.slice(0, 4)}…${hex.slice(-4)}` : hex;
  return algo ? `${algo}:${body}` : body;
}

import type {
  AgentStage,
  ErrorInfo,
  EvidenceRef,
  StageInstance,
  Usage,
} from "@agentrail/contracts";
import { gitChangeHash } from "../canonical.ts";
import type { CompiledWorkflow } from "../compile.ts";
import type { ProducedArtifact, TriageResult } from "../contract.ts";
import { checkTaskList, outputOf, TASKS_TYPE } from "../spawn.ts";
import {
  currentChange,
  latestPull,
  REVIEW_RESPONSE,
  REVIEW_RESPONSE_BYTES,
  type RunView,
  TRANSCRIPT_TYPE,
} from "../state.ts";
import { type DecisionContext, emit } from "./context.ts";

/**
 * An attempt's transcript, as evidence of the stage (never one of the run's named artifacts).
 * The catalog has no transcript field on `stage.completed`, so it is an `artifact.recorded` of
 * type `harness/transcript`, restricted, that the server lists as the stage's transcript.
 */
export function recordTranscript(
  m: DecisionContext,
  stage: StageInstance,
  transcript: EvidenceRef | undefined,
) {
  if (transcript === undefined) return;
  emit(m, "artifact.recorded", {
    manifest: {
      hash: transcript.hash,
      name: "transcript",
      type: TRANSCRIPT_TYPE,
      schemaVersion: 1,
      producedBy: { runId: m.s.runId, stage },
      derivedFrom: [],
      sizeBytes: 0,
      sensitivity: "restricted",
      mediaType: transcript.mediaType ?? "application/x-ndjson",
      createdAt: m.iso,
    },
  });
}

export function stageCompleted(
  m: DecisionContext,
  stage: StageInstance,
  outcome: "succeeded" | "failed" | "canceled",
  usage?: Usage,
  error?: ErrorInfo,
  resume?: string,
) {
  emit(m, "stage.completed", {
    runId: m.s.runId,
    stage,
    outcome,
    ...(usage === undefined ? {} : { usage }),
    ...(error === undefined ? {} : { error }),
    ...(resume === undefined ? {} : { resume }),
  });
}

const RISK = new Set(["low", "medium", "high"]);

export function triageOf(content: unknown): TriageResult | undefined {
  if (typeof content !== "object" || content === null) return undefined;
  const t = content as Record<string, unknown>;
  if (typeof t.class !== "string" || typeof t.summary !== "string" || !RISK.has(String(t.risk)))
    return undefined;
  return t as unknown as TriageResult;
}

function pushRefFor(runId: string, stageId: string) {
  return `refs/heads/factory/${runId}/${stageId}`;
}

export function reviewOutput(view: RunView, stage: AgentStage, config: CompiledWorkflow) {
  const cur = view.current;
  // A ready attempt persisted by an older coordinator carries the decision on the attempt.
  const legacy =
    cur.kind === "agent" &&
    cur.stage.id === stage.id &&
    cur.feedback?.cause === "changes_requested" &&
    currentChange(view)?.stage.id === stage.id;
  if ((!view.reviewFeedback?.[stage.id] && !legacy) || pullNumberOf(view) === undefined)
    return undefined;
  const declared = config.definition.spec.artifacts ?? {};
  const existing = stage.outputs.find((name) => declared[name]?.type === REVIEW_RESPONSE.type);
  if (existing) return { ...REVIEW_RESPONSE, name: existing };
  let name: string = REVIEW_RESPONSE.name;
  for (let i = 2; Object.hasOwn(declared, name); i++) name = `${REVIEW_RESPONSE.name}_${i}`;
  return { ...REVIEW_RESPONSE, name };
}

/** Checks a submission against the stage's declared outputs. Returns why it is invalid, if it is. */
export function invalidOutputs(
  m: DecisionContext,
  stage: AgentStage,
  artifacts: ProducedArtifact[],
  response: ReturnType<typeof reviewOutput>,
  ref = pushRefFor(m.s.runId, stage.id),
): string | undefined {
  const decls = m.config.definition.spec.artifacts ?? {};
  const names = artifacts.map((a) => a.name);
  if (response && !names.includes(response.name)) return "the review needs a written response";
  for (const out of stage.outputs) if (!names.includes(out)) return `the stage must submit ${out}`;
  for (const a of artifacts) {
    if (a.name === response?.name) {
      if (
        a.type !== REVIEW_RESPONSE.type ||
        !Number.isSafeInteger(a.sizeBytes) ||
        a.sizeBytes === undefined ||
        a.sizeBytes <= 0 ||
        a.sizeBytes > REVIEW_RESPONSE_BYTES ||
        names.filter((n) => n === a.name).length !== 1
      )
        return "invalid review response";
      continue;
    }
    if (!stage.outputs.includes(a.name)) return `${a.name} isn't one of the stage's outputs`;
    if (names.filter((n) => n === a.name).length > 1) return `${a.name} was submitted twice`;
    const decl = decls[a.name];
    if (decl && decl.type !== a.type) return `${a.name} must be ${decl.type}, not ${a.type}`;
    if (a.type === "git/change") {
      if (!a.git) return `${a.name} has no git pointer`;
      if (gitChangeHash(a.git) !== a.hash) return `${a.name}'s hash doesn't match its commits`;
      if (a.git.ref !== ref)
        return `${a.name} was pushed to ${a.git.ref}, not the stage's own branch`;
      if (m.s.workItem.repo !== undefined && a.git.repo !== m.s.workItem.repo)
        return `${a.name} is in ${a.git.repo}, not ${m.s.workItem.repo}`;
    }
    if (a.type === "factory/triage" && !triageOf(m.deps.contents.get(a.hash)))
      return `${a.name} isn't a readable triage result`;
    if (a.type === TASKS_TYPE) {
      // What a spawn stage will plan from: refused here, while the agent can still fix it.
      const list = checkTaskList(m.deps.contents.get(a.hash));
      if (!list.ok) return `${a.name} isn't a valid task list (${list.problems[0]})`;
    }
  }
  return undefined;
}

export function recordArtifact(
  m: DecisionContext,
  a: ProducedArtifact,
  stage: StageInstance,
  derivedFrom: string[],
) {
  const prev = m.s.artifacts[a.name];
  if (prev?.hash === a.hash) {
    // A reviewer may receive an explanation with the same code. The new submission
    // supersedes the previous review round even when the two head hashes match.
    for (const approval of Object.values(m.s.approvals)) {
      if (approval.status !== "open" || !approval.guidance?.length) continue;
      const stale = approval.bindsTo.find((b) => b.name === a.name && b.hash === a.hash);
      if (stale)
        emit(m, "approval.invalidated", {
          runId: m.s.runId,
          approvalId: approval.approvalId,
          cause: "new_artifact_version",
          stale,
          currentHash: a.hash,
        });
    }
    return;
  }
  const decl = m.config.definition.spec.artifacts?.[a.name];
  emit(m, "artifact.recorded", {
    manifest: {
      hash: a.hash,
      name: a.name,
      type: a.type,
      schemaVersion: 1,
      producedBy: { runId: m.s.runId, stage },
      derivedFrom,
      ...(prev ? { supersedes: prev.hash } : {}),
      sizeBytes: a.sizeBytes ?? 0,
      sensitivity: decl?.sensitivity ?? "normal",
      ...(a.mediaType === undefined ? {} : { mediaType: a.mediaType }),
      ...(a.git
        ? {
            git: {
              repo: a.git.repo,
              commit: a.git.headSha,
              branch: a.git.ref.replace(/^refs\/heads\//, ""),
              baseRef: a.git.baseRef,
              baseCommit: a.git.baseSha,
            },
          }
        : {}),
      createdAt: m.iso,
    },
  });
  if (!prev) return;
  // A new version strikes out the decisions made on the old one.
  for (const approval of Object.values(m.s.approvals)) {
    if (approval.status !== "open" && approval.status !== "satisfied") continue;
    const stale = approval.bindsTo.find((b) => b.name === a.name && b.hash === prev.hash);
    if (!stale) continue;
    emit(m, "approval.invalidated", {
      runId: m.s.runId,
      approvalId: approval.approvalId,
      cause: "new_artifact_version",
      stale,
      currentHash: a.hash,
    });
  }
}

export function inputHashes(m: DecisionContext, stage: AgentStage): string[] {
  const out: string[] = [];
  for (const ref of stage.inputs ?? []) {
    const a = outputOf(m.s, ref);
    if (a) out.push(a.hash);
  }
  return out;
}

/** The pull request the run opened, from its effects. */
export function pullNumberOf(view: RunView): number | undefined {
  return latestPull(view)?.number;
}

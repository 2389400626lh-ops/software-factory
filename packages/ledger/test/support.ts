/** Builders for catalog events and whole runs. Not a test file. */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Actor, EventEnvelope, EventId, Principal } from "@agentrail/contracts";
import { parseAllDocuments } from "yaml";

export const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

/** Every YAML document in a file under the repo root. */
export function readYamlDocs(path: string): unknown[] {
  return parseAllDocuments(readFileSync(`${repoRoot}${path}`, "utf8")).map((d) => d.toJS());
}

export const exampleEvents = (): EventEnvelope[] =>
  [
    ...readYamlDocs("examples/events/run-lifecycle.yaml"),
    ...readYamlDocs("examples/events/fanout-and-exceptions.yaml"),
  ] as EventEnvelope[];

export const hash = (n: number | string): string =>
  `sha256:${String(n).padStart(4, "0").repeat(16).slice(0, 64)}`;
export const gitSha = (n: number | string): string => String(n).padStart(4, "0").repeat(10);

const system: Actor = { kind: "system", component: "test" };
const user: Actor = { kind: "user", id: "alice" };

export type Emit = (
  type: string,
  stream: string,
  payload: unknown,
  options?: { actor?: Actor; at?: number },
) => EventEnvelope;

/**
 * A log writer for one node. Times are epoch ms; without `at`, each event is `stepMs` after the
 * previous one.
 */
export function makeLog(
  node = "n1",
  startMs = Date.parse("2026-11-02T09:00:00.000Z"),
  stepMs = 1000,
) {
  let seq = 0;
  let now = startMs;
  const events: EventEnvelope[] = [];
  const emit: Emit = (type, stream, payload, options = {}) => {
    seq += 1;
    now = options.at ?? now + stepMs;
    const event: EventEnvelope = {
      id: `${node}:${seq}` as EventId,
      node,
      seq,
      hlc: `${String(now).padStart(15, "0")}:0000:${node}`,
      type,
      typeVersion: 1,
      stream,
      actor: options.actor ?? system,
      occurredAt: new Date(now).toISOString(),
      payload,
    };
    events.push(event);
    return event;
  };
  return { emit, events, at: () => now };
}

export type RunSpec = {
  run: string;
  workItem?: string;
  labels?: string[];
  class?: string;
  requester?: Principal;
};

/** The work item and run.created events every run starts with. */
export function startRun(emit: Emit, spec: RunSpec): { runStream: string; workItem: string } {
  const workItem = spec.workItem ?? `w_${spec.run.slice(2)}`;
  const runStream = `run:${spec.run}`;
  emit("work_item.created", `work_item:${workItem}`, {
    workItem: {
      id: workItem,
      title: `Work for ${spec.run}`,
      source: {
        type: "github.pull_request_labeled",
        externalId: "#913",
        url: "https://github.com/acme/web/pull/913",
      },
      requester: spec.requester ?? { kind: "user", id: "bob" },
      domain: "software",
      repo: "acme/web",
      labels: spec.labels ?? [],
      ...(spec.class === undefined ? {} : { class: spec.class }),
      createdAt: "2026-11-02T09:00:00.000Z",
    },
  });
  emit("run.created", runStream, {
    runId: spec.run,
    workItemId: workItem,
    template: { name: "dev.verify-pr", version: 3, digest: hash("d1") },
    configDigest: hash("c1"),
    initiator: { kind: "system", id: "intake" },
  });
  return { runStream, workItem };
}

export type GateSpec = {
  gate: string;
  result: "pass" | "fail" | "inconclusive" | "error";
  fingerprint?: string;
  flaky?: boolean;
  tests?: string[];
};

/** One gate pass: started, one result per gate, completed. */
export function gatePass(
  emit: Emit,
  runStream: string,
  run: string,
  options: {
    pass: string;
    artifact: string;
    trigger?: "submit" | "new_artifact_version" | "verify_only";
    stage?: string;
    gates: GateSpec[];
    outcome: "satisfied" | "failed" | "error" | "inconclusive";
  },
): void {
  const stage = { id: options.stage ?? "verify", attempt: 1 };
  emit("gate.pass_started", runStream, {
    runId: run,
    stage,
    passId: options.pass,
    trigger: options.trigger ?? "verify_only",
    artifactHash: options.artifact,
    gates: options.gates.map((g) => g.gate),
  });
  for (const g of options.gates) {
    emit(
      "gate.result_recorded",
      runStream,
      {
        runId: run,
        stage,
        passId: options.pass,
        gate: g.gate,
        kind: g.gate === "tests" ? "command" : `builtin.${g.gate}`,
        enforcement: "hard_mandatory",
        result: g.result,
        artifactHash: options.artifact,
        definitionDigest: hash("dd"),
        cached: false,
        evidence: [],
        ...(g.fingerprint === undefined ? {} : { fingerprint: g.fingerprint }),
        ...(g.flaky === undefined ? {} : { flaky: g.flaky }),
        ...(g.tests === undefined
          ? {}
          : { findings: g.tests.map((test) => ({ severity: "low", message: "flaky", test })) }),
      },
      { actor: system },
    );
  }
  emit("gate.pass_completed", runStream, {
    runId: run,
    stage,
    passId: options.pass,
    artifactHash: options.artifact,
    outcome: options.outcome,
    ...(options.outcome === "satisfied"
      ? {}
      : {
          stoppedAt: options.gates.find((g) => g.result !== "pass")?.gate ?? options.gates[0]?.gate,
        }),
  });
}

export function resolve(
  emit: Emit,
  runStream: string,
  run: string,
  resolution: "merged" | "closed",
  options: { artifact?: string; by?: Principal; at?: number } = {},
): EventEnvelope {
  return emit(
    "change.resolved",
    runStream,
    {
      runId: run,
      resolution,
      headSha: gitSha(7),
      ...(options.artifact === undefined ? {} : { artifactHash: options.artifact }),
      ...(options.by === undefined ? {} : { by: options.by }),
      observedVia: "poll",
    },
    options.at === undefined ? {} : { at: options.at },
  );
}

export function status(emit: Emit, runStream: string, run: string, from: string, to: string) {
  return emit(
    "run.status_changed",
    runStream,
    { runId: run, from, to },
    {
      actor: system,
    },
  );
}

/** An agent stage attempt with usage. */
export function agentStage(
  emit: Emit,
  runStream: string,
  run: string,
  options: { stage?: string; attempt?: number; model?: string; usd: number; activeMs?: number },
): void {
  const stage = { id: options.stage ?? "implement", attempt: options.attempt ?? 1 };
  emit("stage.started", runStream, {
    runId: run,
    stage,
    kind: "agent",
    harness: "claude-code",
    model: options.model ?? "anthropic/claude-sonnet-5-5",
  });
  emit("stage.completed", runStream, {
    runId: run,
    stage,
    outcome: "succeeded",
    usage: {
      costUsd: options.usd,
      inputTokens: 1000,
      outputTokens: 100,
      ...(options.activeMs === undefined ? {} : { activeMs: options.activeMs }),
    },
  });
}

/** approval.requested, then one decision (or auto-approval) and, unless rejected, approval.satisfied. */
export function approval(
  emit: Emit,
  runStream: string,
  run: string,
  artifact: string,
  decision: "approve" | "reject" | "edit" | "auto",
  options: { edited?: string; requestedAt?: number; decidedAt?: number } = {},
): void {
  const stage = { id: "review", attempt: 1 };
  const bindsTo = [{ name: "change", hash: artifact }];
  emit(
    "approval.requested",
    runStream,
    {
      runId: run,
      stage,
      approvalId: "ap_1",
      policy: "code_owner",
      bindsTo,
      quorum: [{ group: "default", required: 1 }],
    },
    options.requestedAt === undefined ? {} : { at: options.requestedAt },
  );
  const at = options.decidedAt === undefined ? {} : { at: options.decidedAt };
  if (decision === "auto") {
    emit(
      "approval.auto_approved",
      runStream,
      {
        runId: run,
        stage,
        approvalId: "ap_1",
        policy: "code_owner",
        bindsTo,
        sampledForAudit: false,
      },
      at,
    );
  } else {
    emit(
      "approval.decided",
      runStream,
      {
        runId: run,
        approvalId: "ap_1",
        decision,
        bindsTo,
        channel: "web",
        ...(decision === "edit"
          ? { editedArtifact: { name: "change", hash: options.edited } }
          : {}),
        ...(decision === "reject" ? { comment: "Wrong approach: fix the caller instead." } : {}),
      },
      { actor: user, ...at },
    );
  }
  if (decision !== "reject") {
    const final = decision === "edit" ? (options.edited as string) : artifact;
    emit("approval.satisfied", runStream, {
      runId: run,
      approvalId: "ap_1",
      bindsTo: [{ name: "change", hash: final }],
    });
  }
}

/** An effector applies the approved artifact: effect.requested, then effect.succeeded. */
export function applyEffect(
  emit: Emit,
  runStream: string,
  run: string,
  artifact: string,
  result?: Record<string, unknown>,
): EventEnvelope {
  const effector: Actor = {
    kind: "effector",
    name: "github.merge_pull_request",
    approvalId: "ap_1",
  };
  const key = `${run}:merge:1:github.merge_pull_request`;
  emit("effect.requested", runStream, {
    runId: run,
    stage: { id: "merge", attempt: 1 },
    idempotencyKey: key,
    effect: "github.merge_pull_request",
    kind: "effector",
    approvalId: "ap_1",
    artifactHash: artifact,
  });
  return emit(
    "effect.succeeded",
    runStream,
    {
      runId: run,
      idempotencyKey: key,
      effect: "github.merge_pull_request",
      kind: "effector",
      ...(result === undefined ? {} : { result }),
    },
    { actor: effector },
  );
}

export { user as userActor };

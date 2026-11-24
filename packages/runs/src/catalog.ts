// Provisional v1 catalog. Replace this file with the P0-01 generated contracts.

import type { Actor } from "@agentrail/contracts";
import { z } from "zod";

const id = z.string().min(1);
const nat = z.number().int().nonnegative();
export const artifactSchema = z.strictObject({ hash: id, patchId: id.nullable(), lastPusher: id });
export type Artifact = z.infer<typeof artifactSchema>;
const gate = z.strictObject({
  id,
  tier: nat.exactOptional(),
  enforcement: z.enum(["shadow", "advisory", "soft_mandatory", "hard_mandatory"]),
});
export const externalReasons = [
  "needs_connection",
  "budget_exceeded",
  "no_capacity",
  "waiting_on_dependency",
  "policy_denied",
  "conflict",
] as const;
export const owners = {
  gate_failed: "requester",
  gate_error: "workflow_maintainer",
  needs_connection: "connection_owner",
  budget_exceeded: "requester",
  no_capacity: "pool_operator",
  waiting_on_dependency: "dependency_owner",
  policy_denied: "workflow_maintainer",
  conflict: "requester",
} as const;
export type Reason = keyof typeof owners;
const config = z.strictObject({
  runId: id,
  requester: id,
  starter: id,
  agent: id,
  approvers: z.array(id),
  overrideActors: z.array(id),
  excludeRequester: z.boolean().exactOptional(),
  approvalCount: z.number().int().positive().exactOptional(),
  autoApprove: z.boolean().exactOptional(),
  gates: z.array(gate),
  liveGates: z.array(gate),
  max_gate_retries: nat.exactOptional(),
  maxIterations: z.number().int().positive().exactOptional(),
  waitMs: z.number().int().positive(),
});
export type Config = z.infer<typeof config>;
const result = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("fail"), fingerprint: id }),
  z.strictObject({ kind: z.enum(["pass", "inconclusive", "error"]) }),
]);
function action<K extends string, S extends z.ZodRawShape>(type: K, fields: S) {
  return z.strictObject({ type: z.literal(type), ...fields });
}
export const commandSchema = z.discriminatedUnion("type", [
  action("create", { config }),
  action("start", {}),
  action("provisioned", {}),
  action("stage_completed", {
    stage: z.literal("triage"),
    risk: z.enum(["low", "medium", "high"]),
  }),
  action("submit", { artifact: artifactSchema }),
  action("rebase", { artifact: artifactSchema, clean: z.boolean() }),
  action("gate_result", { hash: id, gate: id, result }),
  action("finish_verification", { hash: id }),
  action("approve", { hash: id }),
  action("reject", { reason: id }),
  action("request_changes", { reason: id }),
  action("waive", { hash: id, gate: id, reason: id }),
  action("resolve_gate", { hash: id, gate: id, pass: z.boolean(), reason: id }),
  action("apply", { hash: id }),
  action("effect_completed", { hash: id }),
  action("rollback_completed", {}),
  action("retry", {}),
  action("guide", { message: id }),
  action("take_over", {}),
  action("cancel", {}),
  action("lease_expired", {}),
  action("timer_fired", {}),
  action("pause", {}),
  action("resume", {}),
  action("ask", { question: id }),
  action("respond", { answer: id }),
  action("block", { reason: z.enum(externalReasons) }),
  action("fanout", { branches: z.array(id).min(2) }),
  action("branch_completed", { branch: id, artifact: artifactSchema }),
  action("select", { branch: id }),
  action("iterate", {}),
  action("no_op", { reason: id }),
  action("fail", { reason: id }),
]);
export type Command = z.infer<typeof commandSchema>;
export const eventNames = {
  create: "run.created",
  start: "run.started",
  provisioned: "run.provisioned",
  stage_completed: "stage.completed",
  submit: "artifact.submitted",
  rebase: "artifact.rebased",
  gate_result: "gate.evaluated",
  finish_verification: "verification.completed",
  approve: "approval.granted",
  reject: "approval.rejected",
  request_changes: "approval.changes_requested",
  waive: "gate.waived",
  resolve_gate: "gate.resolved",
  apply: "effect.started",
  effect_completed: "run.effect_completed",
  rollback_completed: "rollback.completed",
  retry: "run.retried",
  guide: "run.guided",
  take_over: "run.taken_over",
  cancel: "run.canceled",
  lease_expired: "lease.expired",
  timer_fired: "timer.fired",
  pause: "run.paused",
  resume: "run.resumed",
  ask: "input.requested",
  respond: "input.received",
  block: "run.blocked",
  fanout: "fanout.started",
  branch_completed: "branch.completed",
  select: "branch.selected",
  iterate: "loop.advanced",
  no_op: "run.no_op",
  fail: "run.failed",
} as const satisfies Record<Command["type"], string>;
// 'revision' identifies the observed run snapshot. 'at' is coordinator time in ms.
export type Input = { revision: number; at: number; command: Command };
export type RunEvent = {
  type: (typeof eventNames)[Command["type"]];
  typeVersion: 1 | 2;
  payload: Input;
};
export type Recorded = RunEvent & { actor: Actor };
export const inputSchema = z.strictObject({ revision: nat, at: nat, command: commandSchema });

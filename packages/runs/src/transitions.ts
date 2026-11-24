import type { Command } from "./catalog.ts";
import type { Status } from "./state.ts";

type Node = Status | "initial";
const cancelable = [
  "queued",
  "provisioning",
  "running",
  "verifying",
  "awaiting_approval",
  "approved",
  "awaiting_input",
  "paused",
  "stalled",
  "blocked",
] as const;
// Source-specific destinations are shared by command validation and the diagram.
type Edges = Partial<Record<Node, readonly Status[]>>;
function to(sources: readonly Node[], destination: Status): Edges {
  return Object.fromEntries(sources.map((source) => [source, [destination]]));
}
export const transitions: Record<Command["type"], Edges> = {
  create: { initial: ["queued"] },
  start: { queued: ["provisioning"] },
  provisioned: { provisioning: ["running"] },
  stage_completed: { running: ["running"] },
  submit: {
    running: ["verifying", "awaiting_approval"],
    verifying: ["verifying"],
    approved: ["verifying"],
    awaiting_approval: ["verifying", "awaiting_approval"],
    blocked: ["verifying"],
    awaiting_input: ["verifying"],
    paused: ["verifying", "awaiting_approval"],
  },
  rebase: to(["verifying", "approved", "awaiting_approval"], "verifying"),
  gate_result: {
    verifying: ["verifying", "awaiting_input", "running", "blocked"],
    verifying_live: ["verifying_live", "awaiting_input", "blocked", "rolling_back"],
  },
  finish_verification: {
    verifying: ["approved", "awaiting_approval", "running", "blocked"],
    verifying_live: ["succeeded", "rolling_back"],
  },
  approve: { awaiting_approval: ["awaiting_approval", "approved", "running"] },
  reject: to(["awaiting_approval", "blocked", "awaiting_input"], "rejected"),
  request_changes: { awaiting_approval: ["running"] },
  waive: { blocked: ["verifying", "verifying_live"] },
  resolve_gate: {
    awaiting_input: ["verifying", "verifying_live", "running", "blocked", "rolling_back"],
  },
  apply: { approved: ["applying"] },
  effect_completed: { applying: ["verifying_live"] },
  rollback_completed: { rolling_back: ["rolled_back"] },
  retry: {
    blocked: ["queued", "provisioning", "running", "verifying", "verifying_live"],
    stalled: ["provisioning", "running", "verifying"],
  },
  guide: { blocked: ["running"] },
  take_over: { blocked: ["running"] },
  cancel: to(cancelable, "canceled"),
  lease_expired: to(["running", "provisioning", "verifying"], "stalled"),
  timer_fired: {
    ...to(["queued", "awaiting_approval", "stalled"], "expired"),
    awaiting_input: ["expired", "rolling_back"],
    paused: ["expired", "rolling_back"],
    blocked: ["expired", "rolling_back"],
  },
  pause: to(["awaiting_approval", "awaiting_input"], "paused"),
  resume: { paused: ["awaiting_input", "awaiting_approval"] },
  ask: { running: ["awaiting_input"] },
  respond: { awaiting_input: ["running"] },
  block: to(["queued", "provisioning", "running", "verifying"], "blocked"),
  fanout: { running: ["running"] },
  branch_completed: { running: ["running"] },
  select: { running: ["verifying"] },
  iterate: { verifying: ["running"] },
  no_op: { running: ["no_op"] },
  fail: to(["provisioning", "running", "applying", "rolling_back"], "failed"),
};

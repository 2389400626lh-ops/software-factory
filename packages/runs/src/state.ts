import type { Artifact, Config, Reason } from "./catalog.ts";

export const terminals = [
  "succeeded",
  "no_op",
  "rejected",
  "failed",
  "expired",
  "canceled",
  "rolled_back",
] as const;
export type Status =
  | (typeof terminals)[number]
  | "queued"
  | "provisioning"
  | "running"
  | "verifying"
  | "awaiting_approval"
  | "approved"
  | "applying"
  | "verifying_live"
  | "awaiting_input"
  | "paused"
  | "stalled"
  | "blocked"
  | "rolling_back";
export type GateState = {
  id: string;
  tier?: number;
  enforcement: Config["gates"][number]["enforcement"];
  result: "pending" | "retrying" | "inconclusive" | "fail" | "error" | "pass" | "waived";
};
export type Run = {
  status: Status;
  revision: number;
  at: number;
  config: Config;
  stage: "triage" | "plan" | "implement";
  artifact: Artifact | null;
  gates: GateState[];
  approvals: { actor: string; hash: string }[];
  approvalId: string | null;
  reason: Reason | null;
  wait: { owner: string; deadline: number } | null;
  resume: Status | null;
  retries: number;
  lastFailure: string | null;
  branches: { id: string; artifact: Artifact | null }[];
  iteration: number;
  pausedFrom: Status | null;
  input: "question" | "gate" | null;
  human: boolean;
};
export function freshGates(defs: Config["gates"]): GateState[] {
  return defs.map((g) => ({ ...g, result: "pending" }));
}

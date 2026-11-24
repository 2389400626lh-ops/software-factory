import type { Scheduler } from "../src/data/fixture-client.ts";
import type {
  ApprovalPolicy,
  ApprovalRecord,
  ArtifactRef,
  EvidenceCard,
  Principal,
  RunDetail,
} from "../src/model/types.ts";

export const NOW = Date.UTC(2026, 10, 24, 15, 0, 0);

/** A scheduler driven by the test: nothing runs until advance(). */
export function manualScheduler(start = NOW): Scheduler & { advance(ms: number): void } {
  let t = start;
  let seq = 0;
  let queue: { at: number; seq: number; fn: () => void }[] = [];
  return {
    now: () => t,
    after(ms, fn) {
      const item = { at: t + ms, seq: seq++, fn };
      queue.push(item);
      return () => {
        queue = queue.filter((q) => q !== item);
      };
    },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        queue.sort((a, b) => a.at - b.at || a.seq - b.seq);
        const next = queue[0];
        if (!next || next.at > end) break;
        queue.shift();
        t = next.at;
        next.fn();
      }
      t = end;
    },
  };
}

export const people = new Map<string, Principal>([
  ["u_req", { id: "u_req", name: "Requester", handle: "req", kind: "user" }],
  ["u_a", { id: "u_a", name: "Approver A", handle: "a", kind: "user" }],
  ["u_b", { id: "u_b", name: "Approver B", handle: "b", kind: "user" }],
  ["u_c", { id: "u_c", name: "Approver C", handle: "c", kind: "user" }],
  ["agent", { id: "agent", name: "agent", handle: "agent", kind: "agent" }],
]);

export const HASH = `sha256:${"a".repeat(64)}`;
export const HASH2 = `sha256:${"b".repeat(64)}`;

export const artifact = (over: Partial<ArtifactRef> = {}): ArtifactRef => ({
  type: "git/pull_request",
  hash: HASH,
  patchId: "p1",
  version: 1,
  ...over,
});

export const policy = (over: Partial<ApprovalPolicy> = {}): ApprovalPolicy => ({
  groupLabel: "CODEOWNERS",
  eligible: ["u_a", "u_b", "u_c", "u_req"],
  required: 1,
  exclude: ["requester", "run_starter", "agent", "last_pusher"],
  ...over,
});

export const gatesFor = (hash: string, result: EvidenceCard["result"] = "pass"): EvidenceCard[] => [
  {
    gate: "tests",
    kind: "command",
    enforcement: "hard_mandatory",
    result,
    summary: "",
    artifactHash: hash,
  },
  {
    gate: "fail_to_pass",
    kind: "builtin",
    enforcement: "soft_mandatory",
    result: "pass",
    summary: "",
    artifactHash: hash,
  },
  {
    gate: "ai_review",
    kind: "llm_judge",
    enforcement: "advisory",
    result: "pass",
    summary: "",
    artifactHash: hash,
  },
];

export const approval = (over: Partial<ApprovalRecord> = {}): ApprovalRecord => ({
  id: "ap1",
  approverId: "u_a",
  decision: "approve",
  artifactHash: HASH,
  patchId: "p1",
  at: NOW,
  channel: "web",
  ...over,
});

export function run(over: Partial<RunDetail> = {}): RunDetail {
  const a = over.artifact ?? artifact();
  return {
    id: "r_1",
    template: { name: "dev.issue-to-pr", version: 7 },
    domain: "software",
    title: "#1 Test run",
    workItem: { id: "w_1", source: "github", ref: "acme/x#1" },
    state: "awaiting_approval",
    risk: "low",
    requesterId: "u_req",
    startedById: "u_req",
    lastPusherId: "agent",
    stages: [],
    gates: { passed: 3, total: 3, advisoryFindings: 0, failing: 0 },
    costUsd: 1,
    agentMinutes: 1,
    wallMinutes: 1,
    startedAt: NOW,
    updatedAt: NOW,
    autonomy: "approve",
    artifact: a,
    artifactHash: a.hash,
    evidence: gatesFor(a.hash),
    claims: [],
    files: [],
    attempts: [],
    approvals: [],
    policy: policy(),
    timeline: [],
    ...over,
  };
}

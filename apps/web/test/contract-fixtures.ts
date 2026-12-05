/**
 * Contract fixtures for the HTTP client tests: the v1beta1 examples under examples/ (read models
 * and event logs), plus a verify-only run written here in the same shapes. Every document is
 * checked against its schema in contract-map.test.ts, so these are real API v0 payloads.
 * Not a test file.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
  EvidenceCard,
  FactoryEvent,
  InboxItem,
  LedgerEntry,
  RunDetailResponse,
  RunSummary,
} from "@agentrail/contracts";
import { parseAllDocuments } from "yaml";

const examples = fileURLToPath(new URL("../../../examples/", import.meta.url));

function readYaml<T>(path: string): T[] {
  return parseAllDocuments(readFileSync(`${examples}${path}`, "utf8")).map((d) => {
    if (d.errors.length > 0) throw new Error(`${path}: ${d.errors[0]?.message}`);
    return d.toJS() as T;
  });
}

/** examples/ledger/ledger.jsonl: what GET /api/v0/ledger serves. */
export const exampleLedger: LedgerEntry[] = readFileSync(`${examples}ledger/ledger.jsonl`, "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => JSON.parse(line) as LedgerEntry);

export const exampleRuns = readYaml<RunSummary>("read-models/run-summaries.yaml");
export const exampleCard = readYaml<EvidenceCard>(
  "read-models/evidence-card.yaml",
)[0] as EvidenceCard;
export const exampleInbox = readYaml<InboxItem>("read-models/inbox-items.yaml");
export const exampleEvents = [
  ...readYaml<FactoryEvent>("events/run-lifecycle.yaml"),
  ...readYaml<FactoryEvent>("events/domains-and-autonomy.yaml"),
  ...readYaml<FactoryEvent>("events/scim.yaml"),
  ...readYaml<FactoryEvent>("events/fanout-and-exceptions.yaml"),
];

const H = (head: string) => `sha256:${head}${"0".repeat(64 - head.length)}`;
const G = (head: string) => `${head}${"0".repeat(40 - head.length)}`;

export const VERIFY_ID = "r_v921";
const PR_HASH = H("9d41");
const at = (min: number) => new Date(Date.UTC(2026, 10, 24, 10, min, 0)).toISOString();

/** A verify-only run: one gate stage, no agent, no approval. */
export const verifyRun: RunSummary = {
  id: VERIFY_ID,
  workItem: {
    id: "w_921",
    title: "PR #921 Evict LRU entries by byte size",
    externalId: "#921",
    sourceType: "github.pull_request_labeled",
    domain: "software",
  },
  workflow: { name: "verify.pull_request", version: 1 },
  status: "succeeded",
  initiator: { kind: "bot", id: "other-agent-bot" },
  stages: [{ id: "verify", kind: "gate", state: "done" }],
  gates: {
    total: 3,
    passed: 2,
    failed: 0,
    advisory: 1,
    inconclusive: 0,
    error: 0,
    waived: 0,
    pending: 0,
  },
  artifact: {
    name: "change",
    type: "git/pull_request",
    hash: PR_HASH,
    version: 1,
    label: "PR #921",
    git: {
      repo: "acme/api",
      commit: G("4be81a0"),
      baseRef: "main",
      baseCommit: G("c03f9d2"),
      patchId: G("aa11"),
      pullRequest: { number: 921 },
    },
  },
  cost: { usd: 0.18 },
  time: { activeMs: 0, wallMs: 420_000 },
  isolation: "container",
  createdAt: at(0),
  updatedAt: at(7),
  completedAt: at(7),
};

export const verifyCard: EvidenceCard = {
  runId: VERIFY_ID,
  workItem: verifyRun.workItem,
  workflow: verifyRun.workflow,
  approving: [verifyRun.artifact as NonNullable<RunSummary["artifact"]>],
  evidenceHash: H("e5c0"),
  verifiedAt: at(6),
  verifier: { isolation: "container", pool: "laptop" },
  gates: [
    {
      name: "required_checks",
      kind: "builtin.required_checks",
      enforcement: "hard_mandatory",
      state: "done",
      result: "pass",
      artifactHash: PR_HASH,
      summary: "CI 4/4 green",
      cached: true,
      evidence: [
        {
          hash: H("c1"),
          kind: "check_run",
          label: "GitHub checks",
          url: "https://example.invalid/checks/1",
        },
      ],
    },
    {
      name: "tests",
      kind: "command",
      enforcement: "hard_mandatory",
      state: "done",
      result: "pass",
      artifactHash: PR_HASH,
      summary: "538 passed · 1 flaky",
      reproduce: "bun run test src/cache",
      durationMs: 148_000,
      flaky: true,
      findings: [
        { severity: "info", message: "Failed once, passed on rerun", test: "cache > evicts" },
      ],
      evidence: [{ hash: H("1a"), kind: "junit", label: "JUnit report" }],
    },
    {
      name: "ai_review",
      kind: "llm_judge",
      enforcement: "advisory",
      state: "done",
      result: "fail",
      artifactHash: PR_HASH,
      summary: "2 findings",
      judge: { model: "openai/gpt-6.2-sol", confidence: 0.71 },
      findings: [
        {
          severity: "medium",
          message: "Byte size ignores the key",
          path: "src/cache/lru.ts",
          line: 57,
        },
        { severity: "low", message: "Docs are out of date" },
      ],
    },
  ],
  gateSummary: verifyRun.gates,
  claims: [],
  files: [
    { path: "src/cache/lru.ts", added: 64, removed: 18, status: "modified" },
    { path: "src/cache/lru.test.ts", added: 41, removed: 0, status: "added" },
  ],
  diffStat: { files: 2, added: 105, removed: 18 },
  attachments: [{ hash: H("ca"), kind: "check_run", label: "Evidence card on GitHub" }],
  cost: { usd: 0.18 },
  time: { activeMs: 0, wallMs: 420_000 },
};

const envelope = (seq: number, min: number) => ({
  id: `coord-v:${seq}` as const,
  node: "coord-v",
  seq,
  hlc: `0017954${String(seq).padStart(8, "0")}:0000:coord-v`,
  typeVersion: 1 as const,
  stream: `run:${VERIFY_ID}`,
  occurredAt: at(min),
});
const stage = { id: "verify", attempt: 1 };

export const verifyEvents: FactoryEvent[] = [
  {
    ...envelope(1, 0),
    type: "gate.pass_started",
    actor: { kind: "system", component: "verifier" },
    payload: {
      runId: VERIFY_ID,
      stage,
      passId: "pass_1",
      trigger: "verify_only",
      artifactHash: PR_HASH,
      baseSha: G("c03f9d2"),
      gates: ["required_checks", "tests", "ai_review"],
    },
  },
  {
    ...envelope(2, 3),
    type: "gate.result_recorded",
    actor: { kind: "system", component: "verifier" },
    payload: {
      runId: VERIFY_ID,
      stage,
      passId: "pass_1",
      gate: "tests",
      kind: "command",
      enforcement: "hard_mandatory",
      result: "pass",
      artifactHash: PR_HASH,
      definitionDigest: H("dd"),
      cached: false,
      durationMs: 148_000,
      summary: "538 passed · 1 flaky",
      evidence: [{ hash: H("1a"), kind: "junit" }],
      flaky: true,
    },
  },
  {
    ...envelope(3, 6),
    type: "gate.pass_completed",
    actor: { kind: "system", component: "verifier" },
    payload: {
      runId: VERIFY_ID,
      stage,
      passId: "pass_1",
      artifactHash: PR_HASH,
      outcome: "satisfied",
    },
  },
  {
    ...envelope(4, 7),
    type: "run.status_changed",
    actor: { kind: "system" as const, component: "coordinator" } as FactoryEvent["actor"] & {
      kind: "system";
    },
    payload: { runId: VERIFY_ID, from: "verifying", to: "succeeded" },
  } as FactoryEvent,
];

export const verifyDetail: RunDetailResponse = {
  run: verifyRun,
  evidence: [verifyCard],
  events: verifyEvents,
};

/** The r_8f2c run of the examples, with its card and its events. */
export function exampleDetail(): RunDetailResponse {
  const run = exampleRuns[0] as RunSummary;
  return {
    run,
    evidence: [exampleCard],
    events: exampleEvents.filter((e) => e.stream === `run:${run.id}`),
  };
}

import { createHash } from "node:crypto";
import type { Actor, ArtifactManifest, FactoryEvent, Principal } from "@agentrail/contracts";
import type { CatalogFact } from "./core-source.ts";
import { DEMO_CONFIG_BLOB, DEMO_CONFIG_DIGEST } from "./demo-config.ts";

export const DEMO_AGENT_RUN = "r_demoagent";
const MINUTE = 60_000;
const stage = (id: string) => ({ id, attempt: 1 });
const textHash = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

export function demoAgent(
  now: number,
  owner: Principal,
  options: { coreCompatible?: boolean } = {},
) {
  const runId = DEMO_AGENT_RUN;
  const workItemId = "w_demoagent";
  const repo = "example/webhooks";
  // The pinned configuration: its approval policies give each approval's rules.
  const configDigest = DEMO_CONFIG_DIGEST;
  const requester: Principal = { kind: "user", id: "demoauthor", displayName: "Demo requester" };
  const system: Actor = { kind: "system", component: "coordinator" };
  const seed: CatalogFact[] = [];
  const live: Omit<CatalogFact, "at">[] = [];
  const blobs = new Map<string, { content: Uint8Array; mediaType: string }>([
    [DEMO_CONFIG_DIGEST, DEMO_CONFIG_BLOB],
  ]);
  const created = now - 4 * 60 * MINUTE;
  const deadline = new Date(now + 24 * 60 * MINUTE).toISOString();
  const template = { name: "dev.issue-to-pr", version: 1, digest: configDigest };
  const add = <T extends FactoryEvent["type"]>(
    minute: number,
    type: T,
    payload: Extract<FactoryEvent, { type: T }>["payload"],
    actor: Actor = system,
  ) => {
    const stream =
      type === "work_item.created" || type === "work_item.classified"
        ? `work_item:${workItemId}`
        : `run:${runId}`;
    const fact = { stream, actor, type, typeVersion: 1, payload };
    if (minute < 0) live.push(fact);
    else seed.push({ ...fact, at: created + minute * MINUTE });
  };

  function artifact(
    minute: number,
    name: string,
    type: string,
    stageId: string,
    source: { text: string; mediaType: string } | { git: NonNullable<ArtifactManifest["git"]> },
  ) {
    const hash = textHash(
      "text" in source
        ? source.text
        : JSON.stringify({
            baseCommit: source.git.baseCommit,
            commit: source.git.commit,
            repo: source.git.repo,
          }),
    );
    const manifest: ArtifactManifest = {
      name,
      type,
      hash,
      schemaVersion: 1,
      derivedFrom: [],
      sensitivity: "normal",
      producedBy: { runId, stage: stage(stageId) },
      sizeBytes: "text" in source ? Buffer.byteLength(source.text) : 0,
      createdAt: new Date(created + minute * MINUTE).toISOString(),
      ...("text" in source ? { mediaType: source.mediaType } : source),
    };
    if ("text" in source)
      blobs.set(hash, {
        content: new TextEncoder().encode(source.text),
        mediaType: source.mediaType,
      });
    add(minute, "artifact.recorded", { manifest });
    return { name, hash };
  }

  add(0, "work_item.created", {
    workItem: {
      id: workItemId,
      title: "Show delivery attempts on the webhook details page",
      body: "Support needs the time and outcome of each recent delivery attempt.",
      source: {
        type: "github.issue",
        externalId: "#482",
        url: `https://github.com/${repo}/issues/482`,
      },
      requester,
      domain: "software",
      repo,
      labels: ["feature"],
      createdAt: new Date(created).toISOString(),
    },
  });
  add(0, "run.created", {
    runId,
    workItemId,
    template,
    configDigest,
    initiator: { kind: "system", id: "coordinator" },
    params: {
      estimate: {
        usd: { low: 0.2, expected: 0.5, high: 0.8 },
        minutes: { low: 2, expected: 4, high: 6 },
        basis: { kind: "prices", note: "Estimated from model list prices" },
        byStage: [{ stage: "implement", usd: 0.35, minutes: 3 }],
      },
      limits: { max_cost_usd: 2, max_minutes: 480 },
    },
  });
  add(0, "run.status_changed", { runId, from: "queued", to: "running", stage: stage("triage") });
  add(0, "stage.started", { runId, stage: stage("triage"), kind: "agent" });
  const triage = artifact(1, "triage", "factory/triage", "triage", {
    text: JSON.stringify({
      class: "feature",
      risk: "medium",
      summary: "Show recent delivery attempts.",
    }),
    mediaType: "application/json",
  });
  add(1, "stage.submitted", { runId, stage: stage("triage"), artifacts: [triage] });
  add(1, "stage.completed", {
    runId,
    stage: stage("triage"),
    outcome: "succeeded",
    usage: { costUsd: 0.04, activeMs: 40_000 },
  });
  add(1, "work_item.classified", { workItemId, class: "feature", riskTier: "medium" });
  add(1, "run.risk_classified", { runId, tier: "medium", rule: "default" });
  add(1, "stage.started", { runId, stage: stage("plan"), kind: "agent" });
  const spec = artifact(2, "spec", "text/spec", "plan", {
    text: "# Show webhook delivery attempts\n\nList the latest 20 attempts in time order. Include timestamp, duration, and outcome.\n\nTest the empty state and a retried delivery.\n",
    mediaType: "text/markdown; charset=utf-8",
  });
  add(2, "stage.submitted", { runId, stage: stage("plan"), artifacts: [spec] });
  add(2, "stage.completed", {
    runId,
    stage: stage("plan"),
    outcome: "succeeded",
    usage: { costUsd: 0.09, activeMs: 51_000 },
  });

  const review = (
    minute: number,
    stageId: string,
    binding: typeof spec,
    approvalId: string,
    from: "running" | "verifying",
  ) => {
    add(minute, "approval.requested", {
      runId,
      stage: stage(stageId),
      approvalId,
      policy: stageId,
      bindsTo: [binding],
      quorum: [{ group: "owner", required: 1, eligible: [owner] }],
      excluded: [requester],
      expiresAt: deadline,
    });
    add(minute, "run.status_changed", {
      runId,
      from,
      to: "awaiting_approval",
      reason: "approval_required",
      stage: stage(stageId),
      waiting: { owner, deadline },
      detail:
        stageId === "plan_review"
          ? "Review the plan before implementation."
          : "Review the verified change.",
    });
  };
  review(2, "plan_review", spec, "demo-plan-review", "running");
  add(
    40,
    "approval.decided",
    {
      runId,
      approvalId: "demo-plan-review",
      bindsTo: [spec],
      decision: "approve",
      channel: "web",
      group: "owner",
    },
    {
      kind: "user",
      id: owner.id,
    },
  );
  add(40, "approval.satisfied", { runId, approvalId: "demo-plan-review", bindsTo: [spec] });
  add(40, "run.status_changed", {
    runId,
    from: "awaiting_approval",
    to: "running",
    stage: stage("implement"),
  });
  add(40, "stage.started", { runId, stage: stage("implement"), kind: "agent" });
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const pullRequest = { number: 936, url: `https://github.com/${repo}/pull/936` };
  const change = artifact(42, "change", "git/change", "implement", {
    git: {
      repo,
      commit: headSha,
      baseCommit: baseSha,
      branch: `factory/${runId}/implement`,
      // Core currently reserves effect.succeeded for its own outbox envelopes.
      ...(options.coreCompatible ? { pullRequest } : {}),
    },
  });
  add(42, "stage.submitted", { runId, stage: stage("implement"), artifacts: [change] });
  add(42, "stage.completed", {
    runId,
    stage: stage("implement"),
    outcome: "succeeded",
    usage: { costUsd: 0.28, activeMs: 110_000, inputTokens: 12_000, outputTokens: 2_500 },
  });
  const verify = stage("verify");
  const pass = { runId, stage: verify, passId: "demo-agent-pass", artifactHash: change.hash };
  add(42, "run.status_changed", { runId, from: "running", to: "verifying", stage: verify });
  add(42, "stage.started", { runId, stage: verify, kind: "gate" });
  add(42, "gate.pass_started", {
    ...pass,
    trigger: "submit",
    gates: ["tests"],
    plan: [{ gate: "tests", kind: "command", enforcement: "hard_mandatory", tier: "execution" }],
  });
  add(
    43,
    "gate.result_recorded",
    {
      ...pass,
      gate: "tests",
      kind: "command",
      enforcement: "hard_mandatory",
      result: "pass",
      summary: "48 tests passed",
      definitionDigest: configDigest,
      cached: false,
      execution: 1,
      evidence: [],
    },
    { kind: "system", component: "verifier" },
  );
  add(43, "gate.pass_completed", { ...pass, outcome: "satisfied" });
  add(43, "stage.completed", {
    runId,
    stage: verify,
    outcome: "succeeded",
    usage: { costUsd: 0, activeMs: 52_000 },
  });
  const effect = {
    runId,
    idempotencyKey: `${runId}:open_pr:1:github.open_pull_request`,
    effect: "github.open_pull_request",
    kind: "outbox" as const,
  };
  add(43, "stage.started", { runId, stage: stage("open_pr"), kind: "effect" });
  add(43, "effect.requested", { ...effect, stage: stage("open_pr"), artifactHash: change.hash });
  if (!options.coreCompatible)
    add(43, "effect.succeeded", { ...effect, result: { ...pullRequest, headSha } });
  add(43, "stage.completed", { runId, stage: stage("open_pr"), outcome: "succeeded" });
  review(-1, "review", change, "demo-change-review", "verifying");
  return { seed, live, blobs: { get: async (hash: string) => blobs.get(hash) ?? null } };
}

/**
 * More demo agent runs, for what P1-F5's engine fixes changed about approvals:
 *
 * - `r_demohigh`: a high-risk change under `review_high`, which needs two approvals, accepts only
 *   the web app and asks for a written reason even to approve. The owner is one of the reviewers.
 * - `r_demomine`: the owner asked for this one, so separation of duties keeps them from approving,
 *   but they may withdraw the request. Its review was escalated to a lead after three days.
 * - `r_demomerged`: approved, marked ready (`mark_ready`, between `review` and `merge`), merged.
 *
 * They pin the same demo configuration as `r_demoagent` (demo-config.ts).
 */
import { createHash } from "node:crypto";
import type { Actor, ArtifactManifest, FactoryEvent, Principal } from "@agentrail/contracts";
import type { CatalogFact } from "./core-source.ts";
import { DEMO_CONFIG_DIGEST } from "./demo-config.ts";

export const DEMO_HIGH_RISK_RUN = "r_demohigh";
export const DEMO_MINE_RUN = "r_demomine";
export const DEMO_MERGED_RUN = "r_demomerged";

export const DEMO_REVIEWER: Principal = {
  kind: "user",
  id: "demoreviewer",
  displayName: "Demo reviewer",
};
export const DEMO_LEAD: Principal = { kind: "user", id: "demolead", displayName: "Demo lead" };
const REQUESTER: Principal = { kind: "user", id: "demoauthor", displayName: "Demo requester" };

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const textHash = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const stage = (id: string) => ({ id, attempt: 1 });
const system: Actor = { kind: "system", component: "coordinator" };

type RunSpec = {
  runId: string;
  number: number;
  title: string;
  requester: Principal;
  risk: "low" | "high";
  labels: string[];
  /** When the run started, ms before `now`. */
  ago: number;
};

/**
 * One agent run up to its review: triage, a plan the requester approves (high risk only),
 * implement, the gates, a draft pull request, then `approval.requested` under `policy`.
 */
function runUpToReview(
  spec: RunSpec,
  now: number,
  review: {
    policy: string;
    quorum: { group: string; required: number; eligible: Principal[] }[];
    excluded: Principal[];
    waitingOn: Principal;
  },
  coreCompatible: boolean,
) {
  const { runId } = spec;
  const workItemId = `w_${runId.slice(2)}`;
  const repo = "example/webhooks";
  const created = now - spec.ago;
  const facts: CatalogFact[] = [];
  const add = <T extends FactoryEvent["type"]>(
    minute: number,
    type: T,
    payload: Extract<FactoryEvent, { type: T }>["payload"],
    actor: Actor = system,
  ) => {
    const stream = type.startsWith("work_item.") ? `work_item:${workItemId}` : `run:${runId}`;
    facts.push({ stream, actor, type, typeVersion: 1, payload, at: created + minute * MINUTE });
  };
  const texts = new Map<string, { content: Uint8Array; mediaType: string }>();
  const artifact = (
    minute: number,
    name: string,
    type: string,
    stageId: string,
    source: { text: string; mediaType: string } | { git: NonNullable<ArtifactManifest["git"]> },
  ) => {
    const hash = textHash(
      "text" in source ? source.text : `${source.git.repo}@${source.git.commit}`,
    );
    const manifest: ArtifactManifest = {
      name,
      type,
      hash,
      schemaVersion: 1,
      derivedFrom: [],
      sensitivity: "normal",
      producedBy: { runId, stage: stage(stageId) },
      sizeBytes: "text" in source ? new TextEncoder().encode(source.text).byteLength : 0,
      createdAt: new Date(created + minute * MINUTE).toISOString(),
      ...("text" in source ? { mediaType: source.mediaType } : source),
    };
    if ("text" in source)
      texts.set(hash, {
        content: new TextEncoder().encode(source.text),
        mediaType: source.mediaType,
      });
    add(minute, "artifact.recorded", { manifest });
    return { name, hash };
  };
  const agentStage = (
    minute: number,
    id: string,
    made: { name: string; hash: string },
    costUsd: number,
  ) => {
    add(minute, "stage.submitted", { runId, stage: stage(id), artifacts: [made] });
    add(minute, "stage.completed", {
      runId,
      stage: stage(id),
      outcome: "succeeded",
      usage: { costUsd, activeMs: 45_000 },
    });
  };

  add(0, "work_item.created", {
    workItem: {
      id: workItemId,
      title: spec.title,
      source: {
        type: "github.issue",
        externalId: `#${spec.number}`,
        url: `https://github.com/${repo}/issues/${spec.number}`,
      },
      requester: spec.requester,
      domain: "software",
      repo,
      labels: spec.labels,
      createdAt: new Date(created).toISOString(),
    },
  });
  add(0, "run.created", {
    runId,
    workItemId,
    template: { name: "dev.issue-to-pr", version: 1, digest: DEMO_CONFIG_DIGEST },
    configDigest: DEMO_CONFIG_DIGEST,
    initiator: { kind: "system", id: "coordinator" },
    limits: { max_cost_usd: 15, max_minutes: 60, max_gate_retries: 2 },
  });
  add(0, "run.status_changed", { runId, from: "queued", to: "running", stage: stage("triage") });
  add(0, "stage.started", { runId, stage: stage("triage"), kind: "agent" });
  const triage = artifact(1, "triage", "factory/triage", "triage", {
    text: JSON.stringify({ class: "feature", risk: spec.risk, summary: spec.title }),
    mediaType: "application/json",
  });
  agentStage(1, "triage", triage, 0.03);
  add(1, "work_item.classified", { workItemId, class: "feature", riskTier: spec.risk });
  add(1, "run.risk_classified", {
    runId,
    tier: spec.risk,
    rule: spec.risk === "high" ? 0 : "default",
  });

  let minute = 1;
  if (spec.risk !== "low") {
    add(1, "stage.started", { runId, stage: stage("plan"), kind: "agent" });
    const plan = artifact(2, "spec", "text/spec", "plan", {
      text: `# ${spec.title}\n\nRotate the key in two steps: sign with both keys, then drop the old one.\n`,
      mediaType: "text/markdown; charset=utf-8",
    });
    agentStage(2, "plan", plan, 0.08);
    const approvalId = `${runId}-plan-review`;
    add(2, "approval.requested", {
      runId,
      stage: stage("plan_review"),
      approvalId,
      policy: "plan_review",
      bindsTo: [plan],
      quorum: [{ group: "requester", required: 1, eligible: [spec.requester] }],
      excluded: [],
    });
    add(2, "run.status_changed", {
      runId,
      from: "running",
      to: "awaiting_approval",
      reason: "approval_required",
      stage: stage("plan_review"),
      waiting: { owner: spec.requester, deadline: new Date(created + 7 * DAY).toISOString() },
    });
    add(
      20,
      "approval.decided",
      {
        runId,
        approvalId,
        bindsTo: [plan],
        decision: "approve",
        channel: "web",
        group: "requester",
      },
      { kind: "user", id: spec.requester.id },
    );
    add(20, "approval.satisfied", { runId, approvalId, bindsTo: [plan] });
    add(20, "run.status_changed", {
      runId,
      from: "awaiting_approval",
      to: "running",
      stage: stage("implement"),
    });
    minute = 20;
  }

  add(minute, "stage.started", { runId, stage: stage("implement"), kind: "agent" });
  const headSha = textHash(`${runId}:head`).slice(7, 47);
  const pullRequest = {
    number: spec.number + 500,
    url: `https://github.com/${repo}/pull/${spec.number + 500}`,
  };
  const change = artifact(minute + 3, "change", "git/change", "implement", {
    git: {
      repo,
      commit: headSha,
      baseCommit: "b".repeat(40),
      branch: `factory/${runId}/implement`,
      ...(coreCompatible ? { pullRequest } : {}),
    },
  });
  agentStage(minute + 3, "implement", change, 0.3);
  const pass = {
    runId,
    stage: stage("verify"),
    passId: `${runId}-pass`,
    artifactHash: change.hash,
  };
  add(minute + 3, "run.status_changed", {
    runId,
    from: "running",
    to: "verifying",
    stage: stage("verify"),
  });
  add(minute + 3, "stage.started", { runId, stage: stage("verify"), kind: "gate" });
  add(minute + 3, "gate.pass_started", {
    ...pass,
    trigger: "submit",
    gates: ["tests"],
    plan: [{ gate: "tests", kind: "command", enforcement: "hard_mandatory", tier: "execution" }],
  });
  add(
    minute + 4,
    "gate.result_recorded",
    {
      ...pass,
      gate: "tests",
      kind: "command",
      enforcement: "hard_mandatory",
      result: "pass",
      summary: "52 tests passed",
      definitionDigest: DEMO_CONFIG_DIGEST,
      cached: false,
      execution: 1,
      evidence: [],
    },
    { kind: "system", component: "verifier" },
  );
  add(minute + 4, "gate.pass_completed", { ...pass, outcome: "satisfied" });
  add(minute + 4, "stage.completed", {
    runId,
    stage: stage("verify"),
    outcome: "succeeded",
    usage: { costUsd: 0, activeMs: 50_000 },
  });
  const openPr = {
    runId,
    idempotencyKey: `${runId}:open_pr:1:github.open_pull_request`,
    effect: "github.open_pull_request",
    kind: "outbox" as const,
  };
  add(minute + 4, "stage.started", { runId, stage: stage("open_pr"), kind: "effect" });
  add(minute + 4, "effect.requested", {
    ...openPr,
    stage: stage("open_pr"),
    artifactHash: change.hash,
  });
  // Core currently reserves effect.succeeded for its own outbox envelopes.
  if (!coreCompatible)
    add(minute + 4, "effect.succeeded", { ...openPr, result: { ...pullRequest, headSha } });
  add(minute + 4, "stage.completed", { runId, stage: stage("open_pr"), outcome: "succeeded" });

  const approvalId = `${runId}-review`;
  add(minute + 5, "approval.requested", {
    runId,
    stage: stage("review"),
    approvalId,
    policy: review.policy,
    bindsTo: [change],
    quorum: review.quorum,
    excluded: review.excluded,
    expiresAt: new Date(created + 14 * DAY).toISOString(),
  });
  add(minute + 5, "run.status_changed", {
    runId,
    from: "verifying",
    to: "awaiting_approval",
    reason: "approval_required",
    stage: stage("review"),
    waiting: { owner: review.waitingOn, deadline: new Date(created + 14 * DAY).toISOString() },
    detail: "Review the verified change.",
  });
  return { facts, add, change, approvalId, minute: minute + 5, headSha, pullRequest, texts };
}

export function demoAgentRuns(
  now: number,
  owner: Principal,
  options: { coreCompatible?: boolean } = {},
) {
  const core = options.coreCompatible ?? false;
  const seed: CatalogFact[] = [];
  const blobs = new Map<string, { content: Uint8Array; mediaType: string }>();

  // High risk: two reviewers, the web app only, and a written reason even to approve.
  const high = runUpToReview(
    {
      runId: DEMO_HIGH_RISK_RUN,
      number: 488,
      title: "Rotate the webhook signing key",
      requester: REQUESTER,
      risk: "high",
      labels: ["feature", "factory:high-risk"],
      ago: 5 * 60 * MINUTE,
    },
    now,
    {
      policy: "review_high",
      quorum: [{ group: "codeowners", required: 2, eligible: [owner, DEMO_REVIEWER] }],
      excluded: [REQUESTER],
      waitingOn: owner,
    },
    core,
  );
  seed.push(...high.facts);
  for (const [hash, blob] of high.texts) blobs.set(hash, blob);

  // The owner's own request: they can't approve it, but they can withdraw it. After three days
  // the timeout ladder escalated the review to a lead.
  const mine = runUpToReview(
    {
      runId: DEMO_MINE_RUN,
      number: 491,
      title: "Retry failed webhook deliveries with backoff",
      requester: owner,
      risk: "low",
      labels: ["feature"],
      ago: 4 * DAY,
    },
    now,
    {
      policy: "review",
      quorum: [{ group: "codeowners", required: 1, eligible: [DEMO_REVIEWER] }],
      excluded: [owner],
      waitingOn: DEMO_REVIEWER,
    },
    core,
  );
  mine.add(mine.minute + 3 * 24 * 60, "approval.escalated", {
    runId: DEMO_MINE_RUN,
    approvalId: mine.approvalId,
    to: [DEMO_LEAD],
  });
  seed.push(...mine.facts);
  for (const [hash, blob] of mine.texts) blobs.set(hash, blob);

  // Approved, marked ready for review on GitHub, merged.
  const merged = runUpToReview(
    {
      runId: DEMO_MERGED_RUN,
      number: 479,
      title: "Index delivery attempts by webhook",
      requester: REQUESTER,
      risk: "low",
      labels: ["feature"],
      ago: 2 * DAY,
    },
    now,
    {
      policy: "review",
      quorum: [{ group: "codeowners", required: 1, eligible: [owner] }],
      excluded: [REQUESTER],
      waitingOn: owner,
    },
    core,
  );
  const runId = DEMO_MERGED_RUN;
  let m = merged.minute + 30;
  merged.add(
    m,
    "approval.decided",
    {
      runId,
      approvalId: merged.approvalId,
      bindsTo: [merged.change],
      decision: "approve",
      channel: "web",
      group: "codeowners",
    },
    { kind: "user", id: owner.id },
  );
  merged.add(m, "approval.satisfied", {
    runId,
    approvalId: merged.approvalId,
    bindsTo: [merged.change],
  });
  for (const [id, effect] of [
    ["mark_ready", "github.mark_ready"],
    ["merge", "github.merge_pull_request"],
  ] as const) {
    const fx = {
      runId,
      idempotencyKey: `${runId}:${id}:1:${effect}`,
      effect,
      kind: "effector" as const,
    };
    merged.add(m, "stage.started", { runId, stage: stage(id), kind: "effect" });
    merged.add(m, "effect.requested", {
      ...fx,
      stage: stage(id),
      approvalId: merged.approvalId,
      artifactHash: merged.change.hash,
    });
    if (id === "mark_ready") {
      merged.add(m, "run.status_changed", { runId, from: "awaiting_approval", to: "approved" });
      // Only an effector, acting under the approval, moves a run to applying.
      merged.add(
        m,
        "run.status_changed",
        { runId, from: "approved", to: "applying", reason: "effect_started", stage: stage(id) },
        { kind: "effector", name: effect, approvalId: merged.approvalId },
      );
    }
    m += 1;
    merged.add(m, "stage.completed", { runId, stage: stage(id), outcome: "succeeded" });
  }
  merged.add(m, "change.resolved", {
    runId,
    resolution: "merged",
    headSha: merged.headSha,
    artifactHash: merged.change.hash,
    mergeSha: "c".repeat(40),
    by: { kind: "bot", id: "factory-bot" },
    url: merged.pullRequest.url,
    observedVia: "webhook",
  });
  merged.add(m, "run.status_changed", {
    runId,
    from: "applying",
    to: "succeeded",
    reason: "completed",
    detail: "Every stage of the workflow completed.",
  });
  seed.push(...merged.facts);
  for (const [hash, blob] of merged.texts) blobs.set(hash, blob);

  return { seed, blobs };
}

/**
 * Synthetic demo runs for Phase 2 Wave 4 (milestone 2d), in the API's own shapes, following
 * ADR-0019 (budgets), ADR-0020 (previews and joining a session) and the Wave 3 fanout events:
 *
 * - `r_a21`: a partitioned fanout, two branches done and one running. Each branch's change is the
 *   branch's own (`stage.branch`), never the run's current artifact.
 * - `r_a22`: an agent attempt running now, with a preview served and a live session to join.
 * - `r_a23`: refused at admission: the group `demo/web`'s monthly budget can't hold its estimate
 *   (`budget_exceeded` with `blocked.budget`).
 * - `r_a24`: a spawn parent; `r_a25` runs, `r_a26` and `r_a27` wait on their dependencies
 *   (`waiting_on_dependency`).
 *
 * Fake data only. The team demo adds these runs; the solo demo stays as it was.
 */
import type { ArtifactView, BudgetBlock, FanoutView, StageRailItem } from "@agentrail/contracts";
import { BLOB_HASH } from "./blobs.ts";
import {
  type AgentRun,
  agentActor,
  COORDINATOR,
  type Draft,
  draft,
  fakeGit,
  fakeSha,
  finish,
  type Log,
  OWNER,
  REPO,
  REQUESTER,
  rail,
  SECOND,
  spend,
  triaged,
  WORKFLOW,
  waiting,
} from "./scenarios.ts";

const MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString();

/* ------------------------------------------------------------------ the fanout */

export const FANOUT_RUN = "r_a21";
const BRANCHES = [
  {
    branch: "b1",
    partition: "general",
    summary: "Moved the general settings into their own section",
  },
  { branch: "b2", partition: "privacy", summary: "Moved privacy and data export into a section" },
  { branch: "b3", partition: "billing", summary: "Moving billing and invoices into a section" },
] as const;

const fanoutRail = (state: StageRailItem["state"]): StageRailItem[] => [
  { id: "triage", kind: "agent", state: "done" },
  { id: "implement", kind: "fanout", state },
  { id: "verify", kind: "gate", state: "pending" },
  { id: "open_pr", kind: "effect", state: "pending" },
  { id: "review", kind: "approval", state: "pending" },
  { id: "merge", kind: "effect", state: "pending" },
];

/** One branch's agent attempt: its own stage instance, lease and worker. */
function startBranch(d: Draft, branch: string, min: number, worker: string) {
  const stage = { id: "implement", attempt: 1, branch };
  const leaseId = `lease_${d.spec.n}_${branch}`;
  d.emit("stage.started", min, COORDINATOR, {
    runId: d.run.id,
    stage,
    kind: "agent",
    harness: "claude-code",
    model: "anthropic/claude-sonnet-5-5",
    pool: "bench",
    runner: "docker-local",
    isolation: "container",
    leaseId,
  });
  d.emit("lease.granted", min, COORDINATOR, {
    leaseId,
    runId: d.run.id,
    stage,
    worker,
    pool: "bench",
    epoch: 1,
    expiresAt: iso(d.t0 + (min + 30) * MIN),
    heartbeatSeconds: 30,
  });
}

/** A branch submitted its change (and, for b1, its own notes as a spec): the branch's, not the run's. */
function branchDone(d: Draft, branch: string, summary: string, min: number, usd: number) {
  const id = d.run.id;
  const stage = { id: "implement", attempt: 1, branch };
  const hash = fakeSha(`${id}:${branch}:change`);
  const change: ArtifactView = {
    name: "change",
    type: "git/change",
    hash,
    stage,
    createdAt: iso(d.t0 + min * MIN),
    git: {
      repo: REPO,
      ref: `refs/heads/factory/${id}/${branch}`,
      baseSha: fakeGit("main"),
      headSha: fakeGit(`${id}:${branch}`),
    },
  };
  const out: ArtifactView[] = [change];
  if (branch === "b1")
    out.unshift({
      name: "spec",
      type: "text/spec",
      hash: BLOB_HASH.planWebhookV1,
      mediaType: "text/markdown",
      stage,
      createdAt: iso(d.t0 + (min - 1) * MIN),
    });
  d.artifacts.push(...out);
  d.emit("stage.submitted", min, agentActor(id), {
    runId: id,
    stage,
    artifacts: out.map((a) => ({ name: a.name, hash: a.hash })),
  });
  d.emit("stage.completed", min, COORDINATOR, {
    runId: id,
    stage,
    outcome: "succeeded",
    usage: { costUsd: usd, inputTokens: 52_000, outputTokens: 4_100, activeMs: 7 * MIN },
  });
  d.emit("fanout.branch_completed", min + 1, COORDINATOR, {
    runId: id,
    stage: { id: "implement", attempt: 1 },
    branch,
    outcome: "candidate",
    artifactHash: hash,
    summary,
  });
  d.transcripts?.push({ stage, hash: BLOB_HASH.transcriptCsv });
}

export function fanoutRun(now: number, log: Log): AgentRun {
  const d = draft(log, now, {
    n: "a21",
    title: "Split the settings page into three sections",
    body: "Settings is one long page. Split it into General, Privacy and Billing sections.",
    issue: 1081,
    cls: "refactor",
    risk: "medium",
    age: 34,
    triage: "triageReadme",
    requester: SECOND,
  });
  const id = d.run.id;
  triaged(d);
  d.emit("stage.started", 2, COORDINATOR, {
    runId: id,
    stage: { id: "implement", attempt: 1 },
    kind: "fanout",
  });
  d.emit("fanout.started", 2, COORDINATOR, {
    runId: id,
    stage: { id: "implement", attempt: 1 },
    share: "none",
    branches: BRANCHES.map((b) => ({
      branch: b.branch,
      gitBranch: `factory/${id}/${b.branch}`,
      partition: b.partition,
    })),
  });
  startBranch(d, "b1", 2, "mini-1");
  startBranch(d, "b2", 2, "mini-2");
  startBranch(d, "b3", 2, "laptop-avery");
  branchDone(d, "b1", BRANCHES[0].summary, 14, 0.82);
  branchDone(d, "b2", BRANCHES[1].summary, 19, 0.97);
  const fanout: FanoutView = {
    stageId: "implement",
    width: 3,
    share: "none",
    branches: BRANCHES.map((b, i) => ({
      branch: b.branch,
      summary: b.summary,
      state: i < 2 ? "candidate" : "running",
      gates: i < 2 ? { passed: 5, total: 5 } : { passed: 0, total: 5 },
      diffLines: i === 0 ? 212 : i === 1 ? 168 : 0,
      ...(i < 2
        ? {
            artifactHash: fakeSha(`${id}:${b.branch}:change`),
            cost: { usd: i === 0 ? 0.82 : 0.97 },
            startedAt: iso(d.t0 + 2 * MIN),
            endedAt: iso(d.t0 + (i === 0 ? 14 : 19) * MIN),
          }
        : { worker: "laptop-avery", cost: { usd: 0.41 }, startedAt: iso(d.t0 + 2 * MIN) }),
    })),
    blackboard: [],
    next: "Once every branch passes its gates, the factory merges the three onto one branch and runs the gates again on the merge.",
  };
  d.run.fanout = fanout;
  d.run.stages = fanoutRail("running");
  d.run.currentStage = "implement";
  d.run.detail = "2 of 3 branches are done; b3 is still working";
  spend(d, 2.29, 21);
  return finish(d);
}

/* ------------------------------------------------------------------ a live session, a preview */

export const SESSION_RUN = "r_a22";
export const SESSION_LEASE = "lease_a22_implement_1";
export const PREVIEW_URL = "https://mini-1.example.test:7400/";

export function sessionRun(now: number, log: Log): AgentRun {
  const d = draft(log, now, {
    n: "a22",
    title: "Add a dark theme to the account pages",
    body: "Account pages ignore the system theme. Follow it, and add a switch.",
    issue: 1083,
    cls: "feature",
    risk: "low",
    age: 12,
    triage: "triageLocale",
  });
  const id = d.run.id;
  triaged(d);
  d.start("implement", 1, 2);
  const stage = { id: "implement", attempt: 1 };
  const previewId = `pv:${SESSION_LEASE}:5173`;
  d.emit("preview.opened", 4, COORDINATOR, {
    runId: id,
    stage,
    leaseId: SESSION_LEASE,
    previewId,
    port: 5173,
    url: PREVIEW_URL,
    node: "mini-1",
  });
  d.run.previews = [
    { previewId, stage, port: 5173, url: PREVIEW_URL, openedAt: iso(d.t0 + 4 * MIN) },
  ];
  d.run.stages = rail("implement", "running", { skipPlan: true });
  d.run.currentStage = "implement";
  d.run.detail = "The agent is implementing; its preview is open";
  spend(d, 0.74, 9);
  return finish(d);
}

/* ------------------------------------------------------------------ refused at admission */

export const BUDGET_RUN = "r_a23";

export function budgetBlock(now: number): BudgetBlock {
  const d = new Date(now);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return {
    scope: { kind: "group", id: "demo/web" },
    window: "monthly",
    limitUsd: 600,
    spentUsd: 588.4,
    reservedUsd: 9.2,
    expectedUsd: 4.4,
    endsAt: iso(end),
  };
}

/** Drops the draft's start (queued → running, triage's lease): admission refused it first. */
const admittedNot = (d: Draft) => {
  d.events.splice(3);
  d.artifacts.length = 0;
  if (d.transcripts) d.transcripts.length = 0;
};

export function budgetRun(now: number, log: Log): AgentRun {
  const d = draft(log, now, {
    n: "a23",
    title: "Move the docs search to the new index",
    body: "The docs search still reads the old index. Point it at the new one and drop the old.",
    issue: 1084,
    cls: "feature",
    risk: "low",
    age: 3,
    triage: "triageSearch",
  });
  admittedNot(d);
  const budget = budgetBlock(now);
  const detail =
    "The group demo/web's monthly budget is $600.00: $588.40 is spent and open runs hold $9.20, so this run's estimate of $4.40 doesn't fit. An admin can raise the group's budget, or start the run over budget.";
  d.status("queued", "blocked", 0, {
    reason: "budget_exceeded",
    detail,
    waiting: { owner: OWNER, deadline: iso(d.t0 + 7 * 24 * 60 * MIN) },
    blocked: { budget },
  });
  d.run.status = "blocked";
  d.run.reason = "budget_exceeded";
  d.run.detail = detail;
  d.run.blocked = { reason: "budget_exceeded", budget };
  d.run.waiting = waiting(OWNER, d.t0);
  d.run.stages = rail("triage", "pending", { skipPlan: true });
  d.run.cost = { usd: 0 };
  d.run.time = { activeMs: 0, wallMs: d.spec.age * MIN };
  return finish(d);
}

/* ------------------------------------------------------------------ spawn */

export const SPAWN_RUN = "r_a24";
export const CHILDREN = [
  { task: "api", n: "a25", title: "Onboarding checklist: the API", dependsOn: [] as string[] },
  { task: "ui", n: "a26", title: "Onboarding checklist: the page", dependsOn: ["api"] },
  { task: "docs", n: "a27", title: "Onboarding checklist: the help article", dependsOn: ["ui"] },
] as const;

export function spawnParent(now: number, log: Log): AgentRun {
  const d = draft(log, now, {
    n: "a24",
    title: "Ship the onboarding checklist",
    body: "New accounts get a checklist of first steps. Split the work into what can merge alone.",
    issue: 1085,
    cls: "feature",
    risk: "medium",
    age: 50,
    triage: "triageInvite",
  });
  const id = d.run.id;
  triaged(d);
  const stage = { id: "split", attempt: 1 };
  d.emit("stage.started", 3, COORDINATOR, { runId: id, stage, kind: "spawn" });
  d.emit("spawn.planned", 4, COORDINATOR, {
    runId: id,
    stage,
    template: WORKFLOW.name,
    tasks: fakeSha(`${id}:tasks`),
    children: CHILDREN.map((c) => ({
      task: c.task,
      title: c.title,
      workItemId: `w_${c.n}`,
      runId: `r_${c.n}`,
      dependsOn: [...c.dependsOn],
    })),
  });
  d.emit("stage.completed", 5, COORDINATOR, { runId: id, stage, outcome: "succeeded" });
  d.status("running", "succeeded", 5);
  d.run.status = "succeeded";
  d.run.reason = "spawned";
  d.run.detail = "Spawned 3 child runs";
  d.run.childRunIds = CHILDREN.map((c) => `r_${c.n}`);
  d.run.stages = [
    { id: "triage", kind: "agent", state: "done" },
    { id: "split", kind: "spawn", state: "done" },
  ];
  d.run.completedAt = iso(d.t0 + 5 * MIN);
  spend(d, 0.31, 3);
  return finish(d);
}

function child(now: number, log: Log, c: (typeof CHILDREN)[number], age: number): Draft {
  const d = draft(log, now, {
    n: c.n,
    title: c.title,
    body: `Part of “Ship the onboarding checklist” (${SPAWN_RUN}).`,
    issue: 1085,
    cls: "feature",
    risk: "medium",
    age,
    triage: "triageInvite",
  });
  d.workItem.parent = { workItemId: "w_a24", runId: SPAWN_RUN };
  d.run.parentRunId = SPAWN_RUN;
  return d;
}

export function spawnChildren(now: number, log: Log): AgentRun[] {
  const [api, ui, docs] = CHILDREN;
  const running = child(now, log, api, 45);
  triaged(running);
  running.start("implement", 1, 2);
  running.run.stages = rail("implement", "running", { skipPlan: true });
  running.run.currentStage = "implement";
  running.run.detail = "The agent is implementing";
  spend(running, 0.66, 8);

  const waits = [ui, docs].map((c) => {
    const d = child(now, log, c, 45);
    admittedNot(d);
    const on = CHILDREN.find((x) => x.task === c.dependsOn[0]);
    const detail = `Waits until “${on?.title}” (r_${on?.n}) merges`;
    d.status("queued", "blocked", 0, {
      reason: "waiting_on_dependency",
      detail,
      // The requester owns it, but nothing is asked of them: it moves when the dependency merges
      waiting: { owner: REQUESTER, deadline: iso(d.t0 + 30 * 24 * 60 * MIN) },
      blocked: { dependsOn: `w_${on?.n}` },
    });
    d.run.waiting = waiting(REQUESTER, d.t0, 30);
    d.run.status = "blocked";
    d.run.reason = "waiting_on_dependency";
    d.run.detail = detail;
    d.run.blocked = { reason: "waiting_on_dependency", dependsOn: `w_${on?.n}` };
    d.run.stages = rail("triage", "pending", { skipPlan: true });
    d.run.cost = { usd: 0 };
    d.run.time = { activeMs: 0, wallMs: 45 * MIN };
    return d;
  });
  return [finish(running), ...waits.map(finish)];
}

/** Every Wave 4 demo run: the team demo adds them. */
export function wave4Runs(now: number, log: Log): AgentRun[] {
  return [
    fanoutRun(now, log),
    sessionRun(now, log),
    budgetRun(now, log),
    spawnParent(now, log),
    ...spawnChildren(now, log),
  ];
}

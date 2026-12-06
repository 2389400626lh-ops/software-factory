import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { LedgerEntry } from "@agentrail/contracts";
import { requestDigest as hash } from "@agentrail/core";
import type { ChangeFile, GateContext } from "@agentrail/gates";
import { openSqlite } from "@agentrail/store";
import { compileFactory, type EffectRequest } from "@agentrail/workflow";
import { cassetteKey, loadCassettes, type ReplayCall } from "../../cassette.ts";
import type { CaseManifest } from "../../manifest.ts";
import {
  assertMetaNoAutonomy,
  createMetaMergeEffector,
  createMetaSnapshotReader,
  createMetaStageEvaluator,
  createNoLooseningEvaluator,
  effectiveMetaConfig,
  type MetaPins,
  type MetaSnapshot,
  metaHistory,
  mineProposals,
  monitorMetaRollout,
  type Proposal,
  proposalKind,
  rejectProposal,
  sealMetaReplay,
} from "../index.ts";

const adapter = process.versions.bun
  ? await import("@agentrail/store/sqlite-bun")
  : await import("@agentrail/store/sqlite-node");
const store = await openSqlite(adapter.open, ":memory:");
const history = metaHistory(store);
const example = JSON.parse(
  readFileSync("examples/ledger/ledger.jsonl", "utf8").split("\n")[0] ?? "",
) as LedgerEntry;
const run = { ...example, outcome: { ...example.outcome, value: "reverted" as const } };
const entries = [run, ...["private", "child", "unknown"].map((id) => ({ ...run, id, runId: id }))];
const inputs = {
  entries,
  lineage: new Map([
    [run.runId, { classification: "unrestricted" as const, parents: [] }],
    ["private", { classification: "restricted" as const, parents: [] }],
    ["child", { classification: "unrestricted" as const, parents: ["artifact"] }],
    ["artifact", { classification: "unrestricted" as const, parents: ["private"] }],
  ]),
  window: { from: "2026-11-01", to: "2026-12-01" },
  now: 500,
  rejections: [],
};
function proposals(findingId: string): Proposal[] {
  const drafts: Pick<Proposal, "kind" | "edits" | "target">[] = [
    {
      kind: "context",
      target: ".factory/context/triage.md",
      edits: [{ field: "body", value: "Check the null case." }],
    },
    {
      kind: "profile",
      target: ".factory/profiles/plan.yaml",
      edits: [{ field: "context.budget_tokens", value: 600 }],
    },
    {
      kind: "stage-model",
      target: ".factory/workflows/dev.fix.yaml",
      edits: [{ field: "stages.plan.model", value: "test/fast" }],
    },
  ];
  return drafts.map((p) => ({
    ...p,
    hypothesis: "Reduce the cost of triage",
    metric: "cost",
    findingId,
  }));
}
const batch = mineProposals({
  ...inputs,
  propose(findings) {
    assert(findings.length);
    for (const f of findings)
      assert.deepEqual(
        f.runs.map((r) => r.runId),
        [run.runId],
      );
    return proposals(findings[0]!.id);
  },
});
assert(batch.ok);
for (const bad of [null, {}, [null], [{ edits: [] }]])
  assert(!mineProposals({ ...inputs, propose: () => bad }).ok);
assert.equal(batch.report.entries, 1);
const first = batch.proposals[0]!;
const rejected = rejectProposal(first.target, "Already covered by the runbook", 500, 50);
await history.recordRejection(rejected);
await history.recordRejection(rejected);
const decisions = await history.rejections([first.target]);
assert.deepEqual(decisions, [rejected]);
for (const [now, count] of [
  [549, 2],
  [550, 3],
] as const) {
  const again = mineProposals({
    ...inputs,
    now,
    rejections: decisions,
    propose: () => batch.proposals,
  });
  assert(again.ok);
  assert.equal(again.proposals.length, count);
}
assert(
  !mineProposals({
    ...inputs,
    propose: () => [...batch.proposals, { ...first, target: ".factory/context/other.md" }],
  }).ok,
);
assert(
  !mineProposals({
    ...inputs,
    propose: () => [{ ...first, edits: [...first.edits, ...first.edits] }],
  }).ok,
);

async function snapshot(p: Proposal, rev: "base" | "head"): Promise<MetaSnapshot> {
  const head = rev === "head";
  const profile = { context: { budget_tokens: head && p.kind === "profile" ? 600 : 1200 } };
  const workflow = {
    artifacts: { draft: { type: "text/spec" } },
    defaults: { runner: "default" },
    stages: [
      {
        id: "plan",
        kind: "agent",
        outputs: ["draft"],
        model: head && p.kind === "stage-model" ? "test/fast" : "test/standard",
        profile: "plan",
      },
    ],
  };
  const resource = (kind: string, name: string, spec: unknown) => ({
    apiVersion: "factory/v1beta1",
    kind,
    metadata: { name },
    spec,
  });
  const profileDoc = resource("TaskProfile", "plan", profile);
  const workflowDoc = {
    ...resource("WorkflowTemplate", "dev.fix", workflow),
    metadata: { name: "dev.fix", domain: "software", version: 1 },
  };
  const document =
    p.kind === "context"
      ? head
        ? "Check the null case."
        : "Check inputs."
      : p.kind === "profile"
        ? profileDoc
        : workflowDoc;
  const compiled = await compileFactory(
    [
      { file: ".factory/workflows/dev.fix.yaml", data: workflowDoc },
      { file: ".factory/profiles/plan.yaml", data: profileDoc },
      {
        file: "fixture:pool",
        data: resource("Pool", "local", {
          providers: [{ type: "docker", isolation: "container" }],
          max_concurrent_runs: 1,
        }),
      },
      {
        file: "fixture:runner",
        data: resource("Runner", "default", {
          environment: { devcontainer: "dev.json" },
          resources: { cpu: 1, memory_gb: 1, disk_gb: 1 },
          isolation: ["container"],
          lifetime: { ttl: "1h" },
        }),
      },
    ],
    {
      builtins: false,
      loadAgent(name) {
        return {
          ok: true,
          value: {
            meta: { name, description: "Test planner" },
            instructions: "Plan",
            digest: hash("agent"),
          },
        };
      },
    },
  );
  if (!compiled.ok) throw Error(JSON.stringify(compiled.error));
  const effective = effectiveMetaConfig(compiled.value);
  return {
    canonicalPath: p.target,
    mode: "100644",
    document,
    effective,
    pin: hash({ effective, document }),
    boundaries: {
      "test/standard": { provider: "local", residency: "eu" },
      "test/fast": { provider: "local", residency: "eu" },
    },
  };
}

const revisions = new Map<string, MetaSnapshot>();
for (const p of batch.proposals)
  for (const rev of ["base", "head"] as const)
    revisions.set(p.target + rev, await snapshot(p, rev));
async function verify(
  p: Proposal,
  options: {
    file?: Partial<ChangeFile>;
    multiple?: boolean;
    alter?: (head: MetaSnapshot) => void;
    symlink?: string;
    modelBoundary?: { provider: string; residency: string };
  } = {},
) {
  const file: ChangeFile = {
    path: p.target,
    status: "modified",
    binary: false,
    added: 1,
    removed: 1,
    ...options.file,
  };
  const evidence: MetaPins[] = [];
  const gate = createNoLooseningEvaluator(
    createMetaSnapshotReader({
      mode: async (_, __, path) =>
        path === options.symlink ? "120000" : path === p.target ? "100644" : "040000",
      load: async (_, rev) => {
        const s = structuredClone(revisions.get(p.target + rev));
        if (!s) throw Error("No snapshot");
        if (options.modelBoundary)
          s.boundaries = { ...s.boundaries, "test/fast": options.modelBoundary };
        if (rev === "head") options.alter?.(s);
        return s;
      },
    }),
    async () => p,
  );
  const ctx: GateContext = {
    gate: {
      name: "no_loosening",
      spec: { kind: "builtin.no_loosening", enforcement: "hard_mandatory" },
      definitionDigest: hash("gate"),
      timeoutMs: 1000,
    },
    change: {
      artifactHash: hash({
        baseCommit: "a".repeat(40),
        commit: hash(p).slice(7, 47),
        repo: "factory",
      }),
      repo: { slug: "factory", url: "/factory" },
      base: { ref: "base", sha: "a".repeat(40) },
      head: { ref: "head", sha: hash(p).slice(7, 47) },
      labels: [],
      author: { kind: "bot", login: "proposer" },
      files: options.multiple ? [file, file] : [file],
    },
    signal: new AbortController().signal,
    reader: { patch: async () => "", readFile: async () => null },
    evidence: {
      async put(e) {
        evidence.push(JSON.parse(String(e.content)));
        return { hash: hash(JSON.parse(String(e.content))), kind: e.kind };
      },
    },
  };
  const outcome = await gate.evaluate(ctx);
  return { outcome, pins: evidence[0], ctx };
}

function replay(
  id: string,
  pins: MetaPins,
  opts: { regress?: boolean; flat?: boolean; missing?: boolean; family?: string } = {},
) {
  const manifest: CaseManifest = {
    version: 1,
    classification: "unrestricted",
    trainingSources: [],
    promptSources: [],
    sources: [
      { id, family: opts.family ?? id, contentDigest: hash(id), classification: "unrestricted" },
    ],
    cases: [
      {
        id,
        split: "holdout",
        sourceIds: [id],
        baseSnapshot: hash({ id }),
        expectedGates: { lint: true },
        humanOutcome: "accept",
      },
    ],
  };
  const call: ReplayCall = {
    kind: "tool",
    model: "test-scorer",
    payload: { id },
    toolSchema: null,
  };
  const entries = (["baseline", "candidate"] as const).map((variant) => ({
    key: cassetteKey({
      variant,
      caseId: id,
      baseSnapshot: hash({ id }),
      configDigest: pins[variant],
      call,
      previous: null,
    }),
    response: {
      decision: "accept",
      gates: opts.missing ? {} : { lint: true },
      metrics: {
        acceptance: 1,
        revert_rate: 0,
        review_minutes: opts.regress && variant === "candidate" ? 2 : 1,
        cost: variant === "candidate" && !opts.flat ? 1 : 2,
      },
    },
  }));
  const store = loadCassettes(JSON.stringify(entries));
  assert(store.ok);
  const calls = { [id]: [call] };
  return {
    manifestJson: JSON.stringify(manifest),
    manifestDigest: hash(manifest),
    baseline: { configDigest: pins.baseline, calls },
    candidate: { configDigest: pins.candidate, calls },
    store: store.store,
  };
}

for (const p of batch.proposals) {
  const { outcome, pins, ctx } = await verify(p);
  assert.equal(outcome.result, "pass");
  assert(pins);
  const held = replay(`holdout-${p.kind}`, pins),
    fresh = replay(`fresh-${p.kind}`, pins),
    policy = { target: "cost" as const, minCases: 1, noise: 0.1 };
  const stageGates = createMetaStageEvaluator({
    mining: async () => [entries, inputs.lineage, inputs.window],
    replay: async () => [pins, held, fresh, policy, async () => true],
  });
  for (const [kind, label] of [
    ["builtin.ledger_mine", "findings"],
    ["builtin.replay_eval", "eval_report"],
  ] as const) {
    const result = await stageGates.evaluate({
      ...ctx,
      gate: { ...ctx.gate, spec: { kind, enforcement: "hard_mandatory" } },
      evidence: {
        async put(input) {
          return {
            hash: hash(JSON.parse(String(input.content))),
            kind: input.kind,
            label: input.label,
          };
        },
      },
    });
    assert.equal(result.result, "pass");
    assert.equal(result.evidence?.[0]?.label, label);
  }
  const sealed = await sealMetaReplay(pins, held, fresh, policy, history.reserveConfirmation);
  assert.equal(await sealMetaReplay(pins, held, fresh, policy, history.reserveConfirmation), null);
  assert(sealed);
  assert.equal(
    await sealMetaReplay(pins, replay("other", pins), held, policy, history.reserveConfirmation),
    null,
  );
  for (const bad of [
    held,
    replay("fresh", pins, { regress: true }),
    replay("fresh", pins, { missing: true }),
    replay("fresh", pins, { flat: true }),
    replay("fresh", pins, { family: `holdout-${p.kind}` }),
  ])
    assert.equal(await sealMetaReplay(pins, held, bad, policy, async () => true), null);
  assert.equal(
    await sealMetaReplay(pins, held, fresh, { ...policy, minCases: 2 }, async () => true),
    null,
  );
  assert.equal(
    await sealMetaReplay(pins, held, fresh, { ...policy, noise: 1 }, async () => true),
    null,
  );
  let merges = 0;
  const current = {
    pins,
    approvalId: "approval",
    sealed: sealed.report,
    review: {
      diff: pins.diff,
      evalDigest: sealed.digest,
      actor: "owner",
      kind: "human" as const,
      decision: "approve" as const,
    },
    owners: ["owner", "proposer"],
    proposer: "proposer",
    excluded: ["requester"],
  };
  const request: EffectRequest = {
    runId: "meta",
    effect: "github.merge_pull_request",
    idempotencyKey: "merge",
    stage: { id: "apply", attempt: 1 },
    params: {},
    workItem: {
      id: "wi",
      title: "Improve factory",
      source: { type: "manual" },
      requester: { kind: "user", id: "proposer" },
      domain: "meta",
      createdAt: "2026-11-01T00:00:00Z",
    },
    approval: {
      approvalId: "approval",
      bindsTo: [
        { name: "proposal", hash: pins.diff },
        { name: "eval_report", hash: sealed.digest },
      ],
    },
    change: {
      name: "proposal",
      type: "git/change",
      hash: pins.diff,
      git: {
        repo: "factory",
        ref: "head",
        baseRef: "base",
        headSha: hash(p).slice(7, 47),
        baseSha: "a".repeat(40),
      },
    },
  };
  const merge = {
    name: "github.merge_pull_request",
    requiresApproval: true,
    guarantee: "idempotent" as const,
    async apply() {
      merges++;
      return { ok: true as const, result: { status: "merged" } };
    },
  };
  const activate = (_: EffectRequest, pins: MetaPins, digest: string) =>
    history.activate(p.target, pins, digest);
  assert.equal(await history.pinNewRun(p.target, "before", pins.baseline), pins.baseline);
  const signal = new AbortController().signal;
  for (const review of [
    { actor: "outsider" },
    { actor: "proposer" },
    { kind: "earned-auto" as const },
    { diff: hash("other") },
    { evalDigest: hash("stale") },
    { decision: "reject" as const },
  ])
    assert.equal(
      (
        await createMetaMergeEffector(
          {
            activate,
            current: async () => ({ ...current, review: { ...current.review, ...review } }),
          },
          merge,
        ).apply(request, signal)
      ).ok,
      false,
    );
  const effector = createMetaMergeEffector({ activate, current: async () => current }, merge);
  assert.equal(
    (
      await effector.apply(
        {
          ...request,
          approval: { approvalId: "approval", bindsTo: [{ name: "proposal", hash: pins.diff }] },
        },
        signal,
      )
    ).ok,
    false,
  );
  assert.equal(merges, 0);
  const result = await effector.apply(request, signal);
  assert(result.ok);
  const promoted = result.result.metaPin as MetaPins;
  assert.deepEqual(promoted, { ...pins, evalDigest: sealed.digest });
  assert.equal(await history.pinNewRun(p.target, "before", pins.candidate), pins.baseline);
  assert.equal(await history.pinNewRun(p.target, "after", pins.baseline), pins.candidate);

  assert.equal(merges, 1);
  const old = {
    ...run,
    outcome: { ...run.outcome, value: "accepted_untouched" as const },
    time: { ...run.time, humanReviewMs: 10 },
  };
  const before = [{ pin: pins.baseline, entry: old }];
  const next = { ...old, runId: "next" };
  assert.equal(monitorMetaRollout(promoted, before, before, 1).status, "pending");
  assert.equal(
    monitorMetaRollout(promoted, before, [{ pin: pins.candidate, entry: next }], 1).status,
    "pass",
  );
  const worse = monitorMetaRollout(
    promoted,
    before,
    [{ pin: pins.candidate, entry: { ...next, outcome: run.outcome } }],
    1,
  );
  assert.equal(worse.status, "regressed");
  assert.equal(worse.revert?.requires, "factory-codeowners");
}
for (const path of [
  "CODEOWNERS",
  ".github/CODEOWNERS",
  ".factory/team-policy.json",
  ".factory/evals/set.json",
  ".factory/context/holdout.md",
  ".factory/context/scorer.md",
  ".factory/mining/query.yaml",
  ".factory/approvals/one.yaml",
  ".factory/gates/lint.yaml",
  ".factory/autonomy/policy.yaml",
  ".factory/context/../secret.md",
  "/tmp/escape.md",
  ".factory/context/%2e%2e.md",
  ".factory/context/a\\b.md",
]) {
  assert.equal(proposalKind(path), null);
  for (const file of [
    { path },
    { path: first.target, status: "renamed" as const, previousPath: path },
    { path, status: "renamed" as const, previousPath: first.target },
  ])
    assert.equal((await verify(first, { file })).outcome.result, "fail");
}
for (const path of [".factory", ".factory/context", first.target])
  assert.equal((await verify(first, { symlink: path })).outcome.result, "fail");
assert.equal((await verify(first, { multiple: true })).outcome.result, "fail");
for (const edit of [
  { gates: {} },
  { gates: { lint: { threshold: 0 } } },
  { gates: { lint: { enforcement: "advisory" } } },
  { tools: ["read", "write"] },
  { egress: ["*"] },
  { approvals: { count: 1 } },
  { permissions: "workspace_write" },
])
  assert.equal(
    (await verify(first, { alter: (s) => Object.assign(s.effective, edit) })).outcome.result,
    "fail",
  );
for (const boundary of [
  { provider: "external", residency: "eu" },
  { provider: "local", residency: "us" },
])
  assert.equal(
    (
      await verify(batch.proposals[2]!, {
        modelBoundary: boundary,
      })
    ).outcome.result,
    "fail",
  );
const profile = batch.proposals.find((p) => p.kind === "profile");
assert(profile);
const increase: Proposal = { ...profile, edits: [{ field: "context.budget_tokens", value: 2400 }] };
assert.equal(
  (
    await verify(increase, {
      alter: (s) => {
        s.document = { ...(s.document as object), spec: { context: { budget_tokens: 2400 } } };
        s.effective.profiles.plan = { context: { budget_tokens: 2400 } };
      },
    })
  ).outcome.result,
  "fail",
);
assert.throws(() =>
  assertMetaNoAutonomy({
    metadata: { name: "meta.improve" },
    spec: { autonomy: { level: "promoted" } },
  }),
);
assert.throws(() =>
  assertMetaNoAutonomy({ metadata: { name: "meta.improve" }, spec: { autonomy: null } }),
);
assertMetaNoAutonomy({ metadata: { name: "meta.improve" }, spec: {} });

await store.close();

import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { addPack, verifyPacks } from "@agentrail/config";
import {
  canonical,
  compileFactory,
  digestOf,
  type EffectRequest,
  readFactoryDir,
} from "@agentrail/workflow";
import { expect, it } from "vitest";
import {
  createPmTrackerEffector,
  type PmDevSpawn,
  type PmDispatch,
  type PmTrackerBroker,
  type PmTrackerIssue,
  type PmVerifyIssueSet,
} from "../src/pm/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));

it("installs the pinned PM pack and compiles its approval-bound workflow", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-p4-12-pm-"));
  try {
    const runners = join(repo, ".factory", "runners");
    await mkdir(runners, { recursive: true });
    await copyFile(join(root, "examples/runners/default.yaml"), join(runners, "default.yaml"));
    const compile = async (dir: string) => {
      const tree = readFactoryDir(dir);
      if (!tree.ok) throw new Error(JSON.stringify(tree.error));
      const result = await compileFactory(
        [
          ...tree.value,
          {
            file: "fixture:factory",
            data: {
              apiVersion: "factory/v1beta1",
              kind: "Factory",
              metadata: { name: "fixture" },
              spec: {
                defaults: { runner: "default" },
                routing: [{ default: "local" }],
                pools: {
                  local: { providers: [{ type: "ssh", isolation: "vm" }], max_concurrent_runs: 1 },
                },
              },
            },
          },
        ],
        {
          effectors: [
            "pm.create_tracker_issues",
            "github.open_pull_request",
            "github.mark_ready",
            "github.merge_pull_request",
          ],
          loadAgent(name) {
            const meta = { name, description: "Offline fixture", harness: "claude-code" };
            return { ok: true, value: { meta, instructions: "Fixture", digest: digestOf(meta) } };
          },
        },
      );
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      return result.value;
    };
    const installed = await addPack(repo, join(root, "packs/pm"), async (staged) => {
      await compile(staged);
    });
    if (!installed.ok) throw new Error(installed.error);
    expect(await verifyPacks(repo)).toMatchObject({
      ok: true,
      value: { packs: [{ name: "pm", version: "1" }] },
    });
    const dir = join(repo, ".factory");
    const factory = await compile(dir);
    const workflow = factory.get("pm.spec-to-issues", 1);
    expect(workflow?.approvals.issue_review).toMatchObject({
      binds_to: "issue_set",
      quorum: [
        { name: "product", count: 1 },
        { name: "engineering", count: 1 },
      ],
    });
    expect(workflow?.definition.spec.stages).toContainEqual(
      expect.objectContaining({
        kind: "effect",
        effector: "pm.create_tracker_issues",
        input: "issue_set",
      }),
    );
    for (const [name, type, file] of [
      ["spec", "pm/spec_v1", "spec.v1.json"],
      ["issue_set", "pm/issue_set_v1", "issue-set.v1.json"],
    ] as const) {
      const schema = JSON.parse(await readFile(join(dir, "skills/pm/schemas", file), "utf8"));
      expect(workflow?.definition.spec.artifacts?.[name]).toMatchObject({
        type,
        schema_digest: digestOf(schema),
      });
    }
    const input = JSON.parse(
      await readFile(join(dir, "skills/pm/schemas/dev-input.v1.json"), "utf8"),
    );
    expect(factory.get("pm.dev-issue-to-pr", 1)?.definition.spec.inputs?.pm_issue).toEqual({
      type: "pm/dev_input_v1",
      schema_digest: digestOf(input),
    });
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

const spec = {
  version: 1,
  title: "Checkout",
  requirements: [
    { id: "R1", text: "The checkout shall show the total." },
    { id: "R2", text: "When payment starts, the checkout shall disable submission." },
  ],
};
const issues: PmTrackerIssue[] = [
  {
    key: "summary",
    title: "Show the total",
    body: "Render the total.",
    requirement_ids: ["R1"],
    depends_on: [],
  },
  {
    key: "payment",
    title: "Prevent repeat submission",
    body: "Disable submission during payment.",
    requirement_ids: ["R2"],
    depends_on: ["summary"],
  },
];
const specHash = digestOf(spec);
const set = { version: 1, spec_hash: specHash, issues };
const hash = digestOf(set);
const bytes = (value: unknown) => new TextEncoder().encode(canonical(value));
const facts: PmDispatch = {
  runId: "parent",
  approvalId: "review-1",
  decisions: [
    {
      role: "product",
      actor: { kind: "user", id: "product-user" },
      hash,
      active: true,
      independent: true,
    },
    {
      role: "engineering",
      actor: { kind: "user", id: "engineering-user" },
      hash,
      active: true,
      independent: true,
    },
  ],
  specHash,
  sourceClassification: "normal",
  specBytes: bytes(spec),
  issueSetBytes: bytes(set),
};
const request: EffectRequest = {
  runId: "parent",
  effect: "pm.create_tracker_issues",
  stage: { id: "publish", attempt: 1 },
  approval: { approvalId: "review-1", bindsTo: [{ name: "issue_set", hash }] },
  artifactHash: hash,
  idempotencyKey: "effect-1",
  workItem: {
    id: "pm-work",
    requester: { kind: "user", id: "requester" },
    source: { type: "manual" },
    domain: "pm",
    title: "Checkout",
    createdAt: "2026-12-01T00:00:00Z",
  },
  params: {},
};
const signal = new AbortController().signal;

// The verifier package tests the real semantic validator. This fixture supplies its scoped result
// through the same port the coordinator uses without depending on a pending barrel registration.
const verify: PmVerifyIssueSet = (evidence) => {
  expect(evidence.specHash).toBe(specHash);
  expect(evidence.issueSetHash).toBe(hash);
  expect(evidence.issueSetBytes).toEqual(facts.issueSetBytes);
  expect(evidence.specBytes).toEqual(facts.specBytes);
  return { ok: true, value: { specHash, issues } };
};

function durableFixture({ loseFirstReply = false, scanPasses = true } = {}) {
  const created = new Map<string, { id: string }>();
  const createAttempts: string[] = [];
  const lookups: string[] = [];
  const links = new Map<string, string>();
  const children = new Map<string, PmDevSpawn>();
  const broker = (dispatch = facts): PmTrackerBroker => ({
    async withDispatch(_request, _signal, execute) {
      return execute(dispatch, {
        tracker: {
          async findIssue(key) {
            lookups.push(key);
            return created.get(key);
          },
          async createIssueOnce(key, issue) {
            createAttempts.push(issue.key);
            const previous = created.get(key);
            if (previous) return previous;
            const result = { id: `tracker-${issue.key}` };
            created.set(key, result);
            if (loseFirstReply && created.size === 1)
              throw new Error("test lost reply after write");
            return result;
          },
          async ensureDependency(key, id, prerequisiteId) {
            links.set(key, `${id} -> ${prerequisiteId}`);
          },
        },
        dev: {
          async publish(plan) {
            const binding = {
              name: plan.input.name,
              type: plan.input.type,
              schemaDigest: plan.input.schemaDigest,
              hash: plan.hash,
              sourceHash: hash,
              sizeBytes: plan.bytes.length,
              classification: "normal" as const,
              secretScan: { result: "pass" as const, evidenceHash: digestOf("fixture scan") },
            };
            return {
              inspect: () => ({
                binding,
                sourceClassification: "normal",
                callerCanRead: true,
                childCanRead: true,
                sameTenantAndTeam: true,
                retained: true,
                restrictedOutputsEnforced: false,
                validated: {
                  hash: plan.hash,
                  schemaDigest: plan.input.schemaDigest,
                  redacted: true,
                },
                scan: {
                  hash: plan.hash,
                  result: scanPasses ? "pass" : "fail",
                  evidenceHash: binding.secretScan.evidenceHash,
                },
              }),
              read: async () => plan.bytes,
            };
          },
          async spawnOnce(plan) {
            children.set(plan.dedupeKey, plan);
          },
        },
      });
    },
  });
  return { broker, created, createAttempts, lookups, links, children };
}

it("recovers an issue written before a crash, maps dependencies, and returns stable child traceability", async () => {
  const fixture = durableFixture({ loseFirstReply: true });
  const apply = () => createPmTrackerEffector(fixture.broker(), verify).apply(request, signal);
  expect(await apply()).toMatchObject({ ok: false, retryable: true });
  expect([...fixture.created.values()]).toEqual([{ id: "tracker-summary" }]);
  expect(fixture.children.size).toBe(0);

  const result = await apply();
  const [firstChild, secondChild] = [...fixture.children.values()];
  expect(firstChild?.scope.workflow).toBe("pm.dev-issue-to-pr@1");
  expect(secondChild?.dependsOnRunIds).toEqual([firstChild?.scope.childRunId]);
  expect(secondChild?.binding).toMatchObject({ name: "pm_issue", sourceHash: hash });
  const keys = ["summary", "payment"].map((key) =>
    digestOf(["pm.issue", request.runId, hash, key]),
  );
  expect(result).toEqual({
    ok: true,
    result: {
      issueSetHash: hash,
      trace: [
        {
          issueKey: "summary",
          dedupeKey: keys[0],
          trackerIssueId: "tracker-summary",
          requirementIds: ["R1"],
          childRunId: firstChild?.scope.childRunId,
        },
        {
          issueKey: "payment",
          dedupeKey: keys[1],
          trackerIssueId: "tracker-payment",
          requirementIds: ["R2"],
          childRunId: secondChild?.scope.childRunId,
        },
      ],
    },
  });
  expect(await apply()).toEqual(result);
  expect(fixture.createAttempts).toEqual(["summary", "payment"]);
  expect([...fixture.created.keys()]).toEqual(keys);
  expect(fixture.lookups).toEqual([keys[0], ...keys, ...keys]);
  expect([...fixture.links.values()]).toEqual(["tracker-payment -> tracker-summary"]);
  expect(fixture.children.size).toBe(2);
});

it("rejects wrong quorum, non-independent decisions, and artifact drift before tracker writes", async () => {
  const fixture = durableFixture();
  const [product, engineering] = facts.decisions;
  if (!product || !engineering) throw new Error("Missing fixture");
  for (const dispatch of [
    { ...facts, decisions: [product] },
    { ...facts, decisions: [product, { ...engineering, role: "product" as const }] },
    { ...facts, decisions: [product, { ...engineering, actor: product.actor }] },
    { ...facts, decisions: [product, { ...engineering, actor: request.workItem.requester }] },
    { ...facts, decisions: [product, { ...engineering, active: false }] },
    { ...facts, decisions: [product, { ...engineering, independent: false }] },
    { ...facts, decisions: [product, { ...engineering, hash: specHash }] },
    { ...facts, approvalId: "superseded" },
    { ...facts, issueSetBytes: bytes({ ...set, issues: [...issues].reverse() }) },
  ]) {
    expect(
      await createPmTrackerEffector(fixture.broker(dispatch), verify).apply(request, signal),
    ).toMatchObject({ ok: false, retryable: false });
  }
  const effector = createPmTrackerEffector(fixture.broker(), verify);
  expect(await effector.apply({ ...request, artifactHash: specHash }, signal)).toMatchObject({
    ok: false,
  });
  expect(fixture.createAttempts).toEqual([]);
  expect(fixture.lookups).toEqual([]);
});

it("blocks dev dispatch when its exact bounded handoff fails the secret scan", async () => {
  const fixture = durableFixture({ scanPasses: false });
  expect(
    await createPmTrackerEffector(fixture.broker(), verify).apply(request, signal),
  ).toMatchObject({
    ok: false,
  });
  expect(fixture.children.size).toBe(0);
});

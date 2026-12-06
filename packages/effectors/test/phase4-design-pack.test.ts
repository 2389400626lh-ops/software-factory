import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { addPack, verifyPacks } from "@agentrail/config";
import {
  compileFactory,
  digestOf,
  type EffectRequest,
  hashBytes,
  readFactoryDir,
} from "@agentrail/workflow";
import { expect, it, vi } from "vitest";
import {
  createDesignPublicationEffector,
  type DesignPublicationAdapter,
} from "../src/design/index.ts";

const pack = fileURLToPath(new URL("../../../packs/design", import.meta.url));
const revision = {
  figma: { file: "file-test", branch: "branch-test", revision: "figma-1" },
  storybook: { repo: "test/design", pr: 17, head_sha: "a".repeat(40) },
  baseline_digest: digestOf("baseline"),
  renderer_pin_hash: digestOf("renderer"),
  axe_baseline_digest: digestOf("axe baseline"),
  token_registry_digest: digestOf("registry"),
};
const revisionBytes = new TextEncoder().encode(JSON.stringify(revision));
const revisionHash = hashBytes(revisionBytes);
const signal = new AbortController().signal;

it("installs and compiles design.update@1 with its content and schema pins", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-p4-13-design-"));
  try {
    const factoryDir = join(repo, ".factory");
    await mkdir(join(factoryDir, "runners"), { recursive: true });
    await writeFile(
      join(factoryDir, "factory.yaml"),
      `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: design-test }
spec:
  defaults: { runner: test, harness: claude-code }
  pools:
    local: { providers: [{ type: docker, isolation: container }], max_concurrent_runs: 1 }
  routing: [{ default: local }]
`,
    );
    await writeFile(
      join(factoryDir, "runners/test.yaml"),
      `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: test }
spec:
  environment: { image: "test/design:fixture" }
  resources: { cpu: 1, memory_gb: 1 }
  isolation: [container]
`,
    );
    const compile = async (factoryDir: string) => {
      const docs = readFactoryDir(factoryDir);
      if (!docs.ok) throw Error(JSON.stringify(docs.error));
      const compiled = await compileFactory(docs.value, {
        builtins: false,
        effectors: ["design.publish"],
        loadAgent: (name) => ({
          ok: true,
          value: {
            meta: { name, description: "Fixture for the built-in implementation agent" },
            instructions: "Use recorded Design artifacts.",
            digest: digestOf(name),
          },
        }),
      });
      if (!compiled.ok) throw Error(JSON.stringify(compiled.error));
      return compiled.value.get("design.update", 1);
    };
    const installed = await addPack(repo, pack, async (factoryDir) => {
      if (!(await compile(factoryDir))) throw Error("Missing design.update@1");
    });
    expect(installed, installed.ok ? undefined : installed.error).toMatchObject({
      ok: true,
      value: { name: "design", version: "1.0.0" },
    });
    expect((await verifyPacks(repo)).ok).toBe(true);
    const workflow = await compile(factoryDir);
    expect(workflow?.definition.spec.approvals?.designer?.binds_to).toBe("revision");
    expect(workflow?.definition.spec.stages.map((stage) => stage.kind)).toEqual([
      "agent",
      "gate",
      "approval",
      "effect",
    ]);
    const kinds = Object.values(workflow?.gates ?? {}).map((gate) => [gate.kind, gate.enforcement]);
    expect(kinds).toEqual([
      ["builtin.design_visual_diff", "hard_mandatory"],
      ["builtin.design_axe", "hard_mandatory"],
      ["builtin.design_token_lint", "hard_mandatory"],
    ]);
    for (const name of ["revision", "visual_evidence", "axe_report", "token_report"]) {
      const schema = JSON.parse(
        await readFile(join(factoryDir, "skills/design/schemas", `${name}.v1.json`), "utf8"),
      );
      expect(workflow?.definition.spec.artifacts?.[name]).toMatchObject({
        type: `design/${name}_v1`,
        schema_digest: digestOf(schema),
      });
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

function publication() {
  const request: EffectRequest = {
    effect: "design.publish",
    runId: "test-run",
    stage: { id: "publish", attempt: 1 },
    idempotencyKey: "test-publication",
    artifactHash: revisionHash,
    approval: {
      approvalId: "designer-review",
      bindsTo: [{ name: "revision", hash: revisionHash }],
    },
    params: {},
    workItem: {
      id: "design-work",
      title: "Design update",
      source: { type: "manual" },
      requester: { kind: "user", id: "requester" },
      domain: "design",
      createdAt: "2026-12-01T00:00:00Z",
    },
  };
  const approval = {
    id: "designer-review",
    hash: revisionHash,
    verifiedRevisionHash: revisionHash,
    actor: { kind: "user" as const, id: "designer-1" },
    active: true,
    designer: true,
    independent: true,
    channel: "web",
  };
  const publishIfCurrent = vi.fn<DesignPublicationAdapter["publishIfCurrent"]>(async () => ({
    status: "published",
    publicationId: "published-design",
  }));
  const invalidateApproval = vi.fn(async () => {
    approval.active = false;
  });
  const adapter: DesignPublicationAdapter = {
    reconcile: async () => undefined,
    readRevision: async () => revisionBytes,
    approval: async () => approval,
    observe: async () => ({
      figma_revision: revision.figma.revision,
      storybook_head_sha: revision.storybook.head_sha,
      baseline_digest: revision.baseline_digest,
      changedSinceReview: false,
    }),
    publishIfCurrent,
    invalidateApproval,
  };
  return { adapter, request, publishIfCurrent, invalidateApproval };
}

it("publishes the verified and designer-approved revision", async () => {
  const { adapter, request, publishIfCurrent } = publication();
  expect(await createDesignPublicationEffector(adapter).apply(request, signal)).toMatchObject({
    ok: true,
    result: { revisionHash, publicationId: "published-design" },
  });
  expect(publishIfCurrent).toHaveBeenCalledTimes(1);
});

it("refuses approval when mandatory gate evidence is for another revision", async () => {
  const { adapter, request, publishIfCurrent } = publication();
  const approval = adapter.approval;
  adapter.approval = async (...args) => {
    const current = await approval(...args);
    return current && { ...current, verifiedRevisionHash: digestOf("other verified revision") };
  };
  expect((await createDesignPublicationEffector(adapter).apply(request, signal)).ok).toBe(false);
  expect(publishIfCurrent).not.toHaveBeenCalled();
});

for (const [field, value] of [
  ["baseline_digest", digestOf("moved baseline")],
  ["figma_revision", "figma-2"],
  ["storybook_head_sha", "c".repeat(40)],
] as const) {
  it(`invalidates designer approval if ${field} moves after review`, async () => {
    const { request, adapter, publishIfCurrent, invalidateApproval } = publication();
    const observe = adapter.observe;
    adapter.observe = async (...args) => ({ ...(await observe(...args)), [field]: value });
    const effector = createDesignPublicationEffector(adapter);
    expect(await effector.apply(request, signal)).toMatchObject({
      ok: false,
      retryable: false,
      error: { code: "design_approval_invalidated" },
    });
    expect(invalidateApproval).toHaveBeenCalledTimes(1);
    expect(publishIfCurrent).not.toHaveBeenCalled();
    adapter.observe = observe;
    expect((await effector.apply(request, signal)).ok).toBe(false);
    expect(publishIfCurrent).not.toHaveBeenCalled();
  });
}

it("invalidates approval when the conditional submission detects a late race", async () => {
  const { request, adapter, publishIfCurrent, invalidateApproval } = publication();
  publishIfCurrent.mockResolvedValue({ status: "drifted" });
  expect(await createDesignPublicationEffector(adapter).apply(request, signal)).toMatchObject({
    ok: false,
    error: { code: "design_approval_invalidated" },
  });
  expect(invalidateApproval).toHaveBeenCalledTimes(1);
});

it("invalidates approval if a moved revision returned to its reviewed value", async () => {
  const { request, adapter, publishIfCurrent, invalidateApproval } = publication();
  const observe = adapter.observe;
  adapter.observe = async (...args) => ({ ...(await observe(...args)), changedSinceReview: true });
  expect(await createDesignPublicationEffector(adapter).apply(request, signal)).toMatchObject({
    ok: false,
    error: { code: "design_approval_invalidated" },
  });
  expect(invalidateApproval).toHaveBeenCalledTimes(1);
  expect(publishIfCurrent).not.toHaveBeenCalled();
});

it("refuses a revision substituted after approval", async () => {
  const { request, adapter, publishIfCurrent } = publication();
  adapter.readRevision = async () =>
    new TextEncoder().encode(
      JSON.stringify({ ...revision, renderer_pin_hash: digestOf("other renderer") }),
    );
  expect((await createDesignPublicationEffector(adapter).apply(request, signal)).ok).toBe(false);
  expect(publishIfCurrent).not.toHaveBeenCalled();
});

it("reconciles an ambiguous publication across effector restarts without a second write", async () => {
  const { request, adapter, publishIfCurrent } = publication();
  let accepted: string | undefined;
  publishIfCurrent.mockImplementation(async ({ key }) => {
    accepted = key;
    throw Error("test reply lost");
  });
  adapter.reconcile = async (key) =>
    key === accepted ? { publicationId: "published-design" } : undefined;
  expect(await createDesignPublicationEffector(adapter).apply(request, signal)).toMatchObject({
    ok: false,
    retryable: true,
  });
  expect(await createDesignPublicationEffector(adapter).apply(request, signal)).toMatchObject({
    ok: true,
    result: { publicationId: "published-design" },
  });
  expect(publishIfCurrent).toHaveBeenCalledTimes(1);
});

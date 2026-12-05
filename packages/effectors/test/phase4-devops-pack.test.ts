import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type EffectRequest, readFactoryDir } from "@agentrail/workflow";
import { expect, it, vi } from "vitest";
import {
  createDevOpsGateEvaluator,
  createTerraformApplyEffector,
  inspectPlanFloor,
  type PlanTools,
  planDigest,
  prepareTerraformPlan,
  type TerraformApplyOptions,
  verifySavedPlan,
} from "../src/devops/index.ts";

const sha = "sha256:" + "a".repeat(64);
const resource = { mode: "managed", type: "cloud_bucket", provider_config_key: "cloud" };
const module = {
  source: "test/cloud/network",
  version_constraint: "1.2.3",
  module: { resources: [resource] },
};
const configuration = {
  provider_config: {
    cloud: { full_name: "registry.terraform.io/test/cloud", version_constraint: "1.2.3" },
  },
  root_module: { module_calls: { network: module } },
};
const locks = {
  providers: { "registry.terraform.io/test/cloud": { version: "1.2.3", digest: sha } },
  modules: { network: { source: module.source, version: "1.2.3", digest: sha } },
};
const plan = (config: unknown) => ({ format_version: "1.2", configuration: config });
for (const item of [
  { ...resource, provisioners: [{ type: "local-exec" }] },
  { ...resource, provisioners: [{ type: "remote-exec" }] },
  { ...resource, mode: "data", type: "external" },
]) {
  it(`denies nested resource ${JSON.stringify(item)}`, () => {
    const c = structuredClone(configuration);
    Object.assign(c.root_module.module_calls.network.module.resources[0]!, item);
    expect(inspectPlanFloor(plan(c), locks)).toBe(false);
  });
}
it("requires complete and pinned provider and module evidence", () => {
  expect(inspectPlanFloor(plan(configuration), locks)).toBe(true);
  expect(inspectPlanFloor({}, locks)).toBe(false);
  for (const missing of [
    { ...locks, modules: {} },
    { ...locks, providers: {} },
  ])
    expect(inspectPlanFloor(plan(configuration), missing)).toBe(false);
  const c = structuredClone(configuration);
  c.provider_config.cloud.version_constraint = "~> 1";
  expect(inspectPlanFloor(plan(c), locks)).toBe(false);
  const m = structuredClone(configuration);
  m.root_module.module_calls.network.version_constraint = ">= 1";
  expect(inspectPlanFloor(plan(m), locks)).toBe(false);
});
const binary = new Uint8Array([1, 2, 3]);
const json = JSON.stringify(plan(configuration));
function tools(calls: string[][]): PlanTools {
  return {
    locks,
    monthlyBudgetUsd: 100,
    async run(argv, files) {
      calls.push([...argv]);
      if (argv[0] === "terraform") {
        expect(files["saved.tfplan"]).toEqual(binary);
        return { code: 0, stdout: json };
      }
      expect(files["plan.json"]).toBe(json);
      return {
        code: 0,
        stdout:
          argv[0] === "infracost"
            ? JSON.stringify({ currency: "USD", totalMonthlyCost: "90" })
            : argv[0] === "conftest"
              ? JSON.stringify([{ filename: "evidence.json", namespace: "main", successes: 4 }])
              : JSON.stringify({
                  check_type: "terraform_plan",
                  summary: { failed: 0, parsing_errors: 0 },
                  results: { failed_checks: [] },
                }),
      };
    },
  };
}
it("derives and gates the exact saved binary and binds every verdict to both hashes", async () => {
  const calls: string[][] = [];
  const result = await verifySavedPlan(binary, tools(calls));
  expect(result.ok).toBe(true);
  expect(calls.map((c) => c[0])).toEqual(["terraform", "conftest", "checkov", "infracost"]);
  if (result.ok)
    for (const gate of result.gates)
      expect(gate).toMatchObject({ binaryHash: result.binaryHash, jsonHash: result.jsonHash });
});

const target = {
  account: "test-account",
  workspace: "prod",
  base: "main-1",
  state: "lineage:1",
  provider_lock: sha,
  module_lock: sha,
};
const manifest = {
  ...target,
  binary_hash: planDigest(binary),
  json_hash: planDigest(json),
  touches_iam: false,
  resources_deleted: 0,
};
function dispatch(overrides: Partial<TerraformApplyOptions<string>> = {}, artifact = manifest) {
  const bytes = new TextEncoder().encode(JSON.stringify(artifact));
  const hash = planDigest(bytes);
  const stage = { id: "apply", attempt: 1 };
  const request: EffectRequest = {
    runId: "run1",
    stage,
    effect: "terraform.apply",
    idempotencyKey: "apply",
    params: {},
    workItem: {
      id: "wi",
      title: "Apply",
      source: { type: "manual" },
      requester: { kind: "user", id: "author" },
      domain: "devops",
      createdAt: "2026-01-01T00:00:00Z",
    },
    calendar: {
      scope: {
        runId: "run1",
        effect: "terraform.apply",
        stage: { id: "window", attempt: 1 },
        planHash: hash,
      },
    },
    approval: { approvalId: "ap", bindsTo: [{ name: "plan", hash }] },
  };
  const run = vi.fn(async () => {});
  const options: TerraformApplyOptions<string> = {
    read: async (ref) => (ref === hash ? bytes : binary),
    verifier: tools([]),
    current: async () => target,
    run,
    broker: {
      lookup: async () => undefined,
      async submit(intent, execute) {
        await execute("test-token-apply", {
          grantId: "g",
          account: target.account,
          workspace: target.workspace,
          expiresAt: 10000,
          hosts: ["api.test"],
          binaryHash: intent.binaryHash,
        });
        return { ok: true, grantId: "g" };
      },
    },
    ...overrides,
  };
  return {
    apply: () => createTerraformApplyEffector(options).apply(request, new AbortController().signal),
    run,
    request,
  };
}
it("executes only terraform apply with the verified bytes under a fixed filename", async () => {
  const { apply, run, request } = dispatch();
  request.params = { planfile: "other", command: "terraform plan" };
  expect((await apply()).ok).toBe(true);
  expect(run).toHaveBeenCalledWith(
    ["terraform", "apply", "saved.tfplan"],
    { "saved.tfplan": binary },
    "test-token-apply",
    expect.anything(),
    expect.anything(),
  );
});
for (const field of ["binary_hash", "json_hash"] as const)
  it(`rejects substitution of ${field} independently`, async () => {
    const { apply, run } = dispatch({}, { ...manifest, [field]: sha });
    expect((await apply()).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
for (const field of [
  "base",
  "state",
  "provider_lock",
  "module_lock",
  "workspace",
  "account",
] as const)
  it(`refuses ${field} drift before credential release`, async () => {
    const { apply, run } = dispatch({ current: async () => ({ ...target, [field]: "changed" }) });
    expect((await apply()).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
it("returns an earlier receipt despite state drift after success", async () => {
  const { apply, run } = dispatch({
    current: async () => ({ ...target, state: "changed" }),
    broker: {
      lookup: async () => ({ ok: true, grantId: "prior" }),
      submit: async () => {
        throw Error("unexpected");
      },
    },
  });
  expect(await apply()).toMatchObject({ ok: true, result: { grantId: "prior" } });
  expect(run).not.toHaveBeenCalled();
});
for (const tool of ["conftest", "checkov", "infracost"])
  it(`blocks failed ${tool} and over-budget costs`, async () => {
    const verifier = tools([]),
      run = verifier.run;
    verifier.run = (args, files) =>
      args[0] === tool
        ? Promise.resolve({
            code: tool === "infracost" ? 0 : 1,
            stdout: '{"currency":"USD","totalMonthlyCost":"101"}',
          })
        : run(args, files);
    expect((await verifySavedPlan(binary, verifier)).ok).toBe(false);
  });
it("runs the registered pack gate on the bound artifact and records both digests", async () => {
  const calls: string[][] = [];
  const context = {
    gate: { spec: { kind: "builtin.devops_checkov" } },
    signal: new AbortController().signal,
    evidence: { put: vi.fn(async () => ({ kind: "report" as const, hash: sha })) },
  };
  const gate = createDevOpsGateEvaluator(async () => ({
    binary,
    binaryHash: planDigest(binary),
    jsonHash: planDigest(json),
    tools: tools(calls),
  }));
  expect((await gate.evaluate(context)).result).toBe("pass");
  expect(calls.map((c) => c[0])).toEqual(["terraform", "checkov"]);
  expect(context.evidence.put).toHaveBeenCalledWith(
    expect.objectContaining({ content: expect.stringContaining(planDigest(json)) }),
  );
  const substituted = createDevOpsGateEvaluator(async () => ({
    binary,
    binaryHash: sha,
    jsonHash: planDigest(json),
    tools: tools([]),
  }));
  expect((await substituted.evaluate(context)).result).toBe("fail");
});

it("captures a read-only saved plan and produces the reviewed manifest from verifier observations", async () => {
  const capture = vi.fn(async () => ({ binary, target }));
  const result = await prepareTerraformPlan({ capture, tools: tools([]), touchesIam: () => true });
  expect(capture).toHaveBeenCalledWith(["terraform", "plan", "-input=false", "-out=saved.tfplan"]);
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.artifact).toMatchObject({
      ...target,
      binary_hash: planDigest(binary),
      json_hash: planDigest(json),
      touches_iam: true,
      resources_deleted: 0,
    });
    expect(result.planHash).toBe(planDigest(result.manifestBytes));
  }
});
it("ships the same three-day calendar wait and unconditional quorum in the pack and example", () => {
  const root = new URL("../../../", import.meta.url);
  const pack = new URL("packs/devops/workflows/", root);
  expect(readFileSync(new URL("devops.plan-apply.yaml", pack), "utf8")).toBe(
    readFileSync(new URL("examples/workflows/devops.plan-apply.yaml", root), "utf8"),
  );
  const docs = readFactoryDir(fileURLToPath(pack));
  expect(docs.ok && docs.value[0]?.data).toMatchObject({
    spec: {
      stages: [
        { id: "plan", gates: ["opa", "checkov", "infracost_budget"] },
        { kind: "approval", policy: "two_person_plus_security" },
        {
          kind: "wait",
          calendar: "changes",
          until: "calendar.in_window",
          timeout: "3d",
          on_timeout: "expire",
        },
        { kind: "effect", input: "plan", effector: "terraform.apply" },
      ],
      approvals: {
        two_person_plus_security: {
          binds_to: "plan",
          quorum: [
            { name: "platform", count: 2 },
            { name: "security", count: 1, when: "plan.touches_iam" },
          ],
        },
      },
    },
  });
});
it("evaluates the pack's mandatory freshness precondition against the live target", async () => {
  const current = { ...target };
  const gate = createDevOpsGateEvaluator(async () => ({
    binary,
    binaryHash: planDigest(binary),
    jsonHash: planDigest(json),
    tools: tools([]),
    targets: { approved: target, current },
  }));
  const context = {
    gate: { spec: { kind: "builtin.devops_base_unchanged" } },
    signal: new AbortController().signal,
    evidence: { put: async () => ({ kind: "report" as const, hash: sha }) },
  };
  expect((await gate.evaluate(context)).result).toBe("pass");
  current.state = "moved";
  expect((await gate.evaluate(context)).result).toBe("fail");
});
it("accepts an immutable Git module revision and rejects a movable ref", () => {
  const commit = "a".repeat(40);
  for (const [revision, allowed] of [
    [commit, true],
    ["main", false],
  ] as const) {
    const source = `git::https://vcs.test/modules/network.git?ref=${revision}`;
    const conf = {
      ...configuration,
      root_module: { module_calls: { network: { source, module: module.module } } },
    };
    const deps = { ...locks, modules: { network: { source, version: commit, digest: sha } } };
    expect(inspectPlanFloor(plan(conf), deps)).toBe(allowed);
  }
});

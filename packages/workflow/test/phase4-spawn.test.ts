import { execFileSync } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkExpression } from "@agentrail/cel";
import { describe, expect, it } from "vitest";
import {
  authorizeSpawnInputs,
  compileFactory,
  digestOf,
  type FactoryDocument,
  type HandoffAuthority,
  hashBytes,
  memoryBlobStore,
  memoryStore,
  readFactoryDir,
  readSpawnInput,
  type SchedulerOptions,
  scriptedEffectors,
  scriptedExecutor,
  simpleApprovalPolicies,
  spawnedIds,
  spawnKey,
  type WorkItemRequest,
} from "../src/index.ts";
import {
  factoryYaml,
  loadAgent,
  requester,
  reviewer,
  runnerYaml,
  START,
  setup,
} from "./fixture.ts";

const text = '{"issue":"redacted"}';
const bytes = new TextEncoder().encode(text);
const schema = { type: "object", properties: { issue: { type: "string" } }, required: ["issue"] };
const input = {
  ref: "publish.repro",
  name: "repro",
  type: "sre/repro",
  sensitivity: "restricted" as const,
  schemaDigest: digestOf(schema),
};
const binding = {
  name: input.name,
  type: input.type,
  schemaDigest: input.schemaDigest,
  hash: hashBytes(bytes),
  sourceHash: hashBytes("restricted source"),
  sizeBytes: bytes.length,
  classification: "normal" as const,
  secretScan: { result: "pass" as const, evidenceHash: hashBytes("scan report") },
  sanitizationApprovalId: "approval-1",
};
const facts = {
  binding,
  sourceClassification: "restricted" as const,
  callerCanRead: true,
  childCanRead: true,
  sameTenantAndTeam: true,
  retained: true,
  restrictedOutputsEnforced: false,
  validated: { hash: binding.hash, schemaDigest: input.schemaDigest, redacted: true as const },
  scan: {
    result: "pass" as const,
    hash: binding.hash,
    evidenceHash: binding.secretScan.evidenceHash,
  },
  approval: {
    id: "approval-1",
    actor: requester,
    sourceHash: binding.sourceHash,
    derivativeHash: binding.hash,
    canReadSource: true,
  },
};
const scope = {
  parentRunId: "parent",
  childRunId: "child",
  workflow: "acme.child@1",
  caller: requester,
};
const authority = (inspect: HandoffAuthority["inspect"] = () => facts): HandoffAuthority => ({
  inspect,
  read: async () => bytes,
});
function workflow(name: string, spec: unknown): FactoryDocument {
  return {
    file: `.factory/workflows/${name}.yaml`,
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name, version: 1 },
      spec,
    },
  };
}
const parent = (ref = input.ref, repeat = false) => {
  const stages = [
    { id: "publish", kind: "agent", outputs: ["tasks", "repro"] },
    { id: "fan", kind: "spawn", template: "acme.child", from: "tasks", inputs: [ref] },
  ];
  return workflow("acme.parent", {
    artifacts: {
      repro: {
        type: input.type,
        schema_digest: input.schemaDigest,
        schema,
        sensitivity: "restricted",
      },
      tasks: { type: "factory/tasks" },
    },
    defaults: { limits: { max_cost_usd: 100, max_hours: 1 } },
    stages: repeat
      ? [
          {
            id: "repeat",
            kind: "loop",
            max_iterations: 2,
            until: "repeat.generation >= 2",
            body: stages,
          },
        ]
      : stages,
  });
};
const child = workflow("acme.child", {
  inputs: { repro: { type: input.type, schema_digest: input.schemaDigest } },
  artifacts: { result: { type: "text/spec" } },
  stages: [
    { id: "write", kind: "agent", outputs: ["result"] },
    { id: "publish_result", kind: "effect", effector: "github.open_pull_request", input: "result" },
  ],
});
const tasks = ["one", "two", "three"].map((id) => ({
  id,
  title: id,
  body: "private task context",
}));

function storage() {
  return { blobs: memoryBlobStore(), store: memoryStore(), clock: { now: START } };
}
async function world(
  handoffs: HandoffAuthority,
  shared = storage(),
  repeated = false,
  publication?: SchedulerOptions["restrictedPublication"],
) {
  const executor = scriptedExecutor({ blobs: shared.blobs, tasks: { publish: tasks } });
  return setup({
    ...shared,
    docs: [parent(input.ref, repeated), child],
    engine: { handoffs },
    scheduler: {
      ...(publication && { restrictedPublication: publication }),
      executor: {
        async run(req, hooks) {
          const result = await executor.run(req, hooks);
          if (result.kind === "submitted")
            for (const a of result.artifacts) {
              if (a.name !== "repro") continue;
              Object.assign(a, {
                hash: await shared.blobs.put(bytes, "application/json"),
                sizeBytes: bytes.length,
                mediaType: "application/json",
              });
            }
          return result;
        },
      },
    },
  });
}

describe("typed spawn handoffs", () => {
  it("checks phase 4 CEL with declared bindings and rejects implicit clock reads", async () => {
    for (const site of ["wait-until", "loop-until", "spawn-input"] as const)
      expect(checkExpression({ site, expression: "now()", expect: "any" }).ok).toBe(false);
    expect(
      checkExpression({ site: "wait-until", expression: "calendar.in_window", expect: "bool" }).ok,
    ).toBe(true);
    expect(
      checkExpression({
        site: "loop-until",
        variables: { search: { generation: "int" } },
        expression: "search.generation > 1",
        expect: "bool",
      }).ok,
    ).toBe(true);
    for (const ref of ["publish.other", "unknown.repro", "now()"]) {
      const built = await compileFactory([factoryYaml(), runnerYaml, parent(ref), child], {
        loadAgent,
      });
      expect(built.ok).toBe(false);
    }
  });

  for (const fault of ["child grant", "caller grant", "size", "scan"] as const) {
    it(`rejects a second child's invalid ${fault} before creating the first`, async () => {
      const t = await world(
        authority((s) => {
          if (s.childRunId !== spawnedIds(spawnKey(s.parentRunId, "fan", "two")).runId)
            return facts;
          if (fault === "child grant") return { ...facts, childCanRead: false };
          if (fault === "caller grant") return { ...facts, callerCanRead: false };
          if (fault === "size") return { ...facts, binding: { ...binding, sizeBytes: 16385 } };
          const { secretScan: _, ...unscanned } = binding;
          return { ...facts, binding: unscanned as typeof binding };
        }),
      );
      const id = await t.submit({ workflow: "acme.parent", requester });
      await t.drain();
      expect((await t.view(id)).current).toMatchObject({
        kind: "blocked",
        reason: "policy_denied",
      });
      expect((await t.events()).filter((e) => e.type === "run.created")).toHaveLength(1);
      expect((await t.types(id)).includes("spawn.planned")).toBe(false);
    });
  }
  it("rejects excessive per-child bytes or input count from metadata alone", () => {
    const inspect: HandoffAuthority["inspect"] = (_scope, input) => ({
      ...facts,
      binding: { ...binding, name: input.name, sizeBytes: 16384 },
    });
    const check = (count: number) =>
      authorizeSpawnInputs(
        authority(inspect),
        scope,
        Array.from({ length: count }, (_, i) => ({ ...input, name: `input_${i}` })),
        () => ({ ...binding, sizeBytes: 16384 }),
      ).ok;
    expect(check(4)).toBe(true);
    expect(check(5)).toBe(false);
    expect(check(17)).toBe(false);
  });

  it("requires an exact source-authorized human approval and output controls for inherited restrictions", async () => {
    const check = (a?: HandoffAuthority) =>
      authorizeSpawnInputs(a, scope, [input], () => binding).ok;
    expect(check()).toBe(false);
    const { approval: _approval, ...noApproval } = facts;
    expect(check(authority(() => noApproval))).toBe(false);
    expect(check(authority(() => ({ ...facts, sameTenantAndTeam: false })))).toBe(false);
    for (const approval of [
      { ...facts.approval, canReadSource: false },
      { ...facts.approval, sourceHash: binding.hash },
      { ...facts.approval, derivativeHash: binding.sourceHash },
      { ...facts.approval, actor: { kind: "bot" as const, id: "agent" } },
    ])
      expect(check(authority(() => ({ ...facts, approval })))).toBe(false);
    const restricted = { ...facts, binding: { ...binding, classification: "restricted" as const } };
    const { sanitizationApprovalId: _id, ...unsigned } = restricted.binding;
    expect(
      check(
        authority(() => ({ ...restricted, restrictedOutputsEnforced: true, binding: unsigned })),
      ),
    ).toBe(false);
    expect(check(authority(() => restricted))).toBe(false);
    expect(check(authority(() => ({ ...restricted, restrictedOutputsEnforced: true })))).toBe(true);
    expect(check(authority())).toBe(true);
    expect(
      (
        await readSpawnInput(
          authority(() => undefined),
          scope,
          input,
          binding,
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await readSpawnInput(
          { ...authority(), read: async () => new Uint8Array(bytes.length) },
          scope,
          input,
          binding,
        )
      ).ok,
    ).toBe(false);
  });

  it("carries restricted classification into child output manifests and rechecks each read", async () => {
    let retained = true;
    const t = await world(
      authority(({ caller }) => ({
        ...facts,
        retained,
        callerCanRead: caller.id === requester.id,
        restrictedOutputsEnforced: true,
        binding: { ...binding, classification: "restricted" },
      })),
    );
    const id = await t.submit({ workflow: "acme.parent", requester });
    await t.drain();
    const kid = spawnedIds(spawnKey(id, "fan", "one")).runId;
    const outputs = (await t.events(kid)).filter(
      (e) => e.type === "artifact.recorded" && "manifest" in e.payload,
    );
    expect(outputs).toContainEqual(
      expect.objectContaining({
        payload: {
          manifest: expect.objectContaining({ name: "result", sensitivity: "restricted" }),
        },
      }),
    );
    expect(await t.engine.readChildInput(kid, "repro", requester)).toEqual({
      ok: true,
      value: JSON.parse(text),
    });
    expect((await t.engine.readChildInput(kid, "repro", { kind: "user", id: "another" })).ok).toBe(
      false,
    );
    expect((await t.engine.readChildInput(kid, binding.hash, requester)).ok).toBe(false);
    retained = false;
    expect((await t.engine.readChildInput(kid, "repro", requester)).ok).toBe(false);
  });

  it("validates the second child's actual bytes before any child creation", async () => {
    const t = await world({
      ...authority(),
      read: async (scope) =>
        scope.childRunId === spawnedIds(spawnKey(scope.parentRunId, "fan", "two")).runId
          ? new Uint8Array(bytes.length)
          : bytes,
    });
    const id = await t.submit({ workflow: "acme.parent", requester });
    await t.drain();
    expect((await t.types(id)).includes("spawn.planned")).toBe(true);
    expect((await t.view(id)).current.kind).toBe("blocked");
    expect((await t.events()).filter((e) => e.type === "run.created")).toHaveLength(1);
  });

  it("keeps nested spawn plans and child dedupe keys distinct across loop iterations", async () => {
    const t = await world(authority(), storage(), true);
    const id = await t.submit({ workflow: "acme.parent", requester });
    await t.drain();
    const run = await t.view(id);
    expect(run.status).toBe("succeeded");
    for (const iteration of [1, 2]) {
      const stage = `repeat.fan.i${iteration}`;
      const plan = run.spawned?.[stage];
      expect(plan?.stage.iteration).toBe(iteration);
      expect(plan?.children[0]?.runId).toBe(spawnedIds(spawnKey(id, stage, "task_1")).runId);
      expect(plan?.children[0]?.inputs).toEqual([binding]);
    }
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("reconstructs byte-identical requests, bindings and keys after a mid-spawn restart", async () => {
    const shared = storage();
    const first = await world(authority(), shared);
    const before: WorkItemRequest[] = [];
    let reached!: () => void;
    const interrupted = new Promise<void>((resolve) => {
      reached = resolve;
    });
    first.engine.spawnThrough(async (req) => {
      before.push(structuredClone(req));
      if (before.length === 1) return first.coordinator.submitWorkItem(req);
      reached();
      return new Promise(() => {});
    });
    const id = await first.submit({ workflow: "acme.parent", requester });
    void first.drain().catch(() => {});
    await interrupted;
    const second = await world(authority(), shared);
    const after: WorkItemRequest[] = [];
    second.engine.spawnThrough((req) => {
      after.push(structuredClone(req));
      return second.coordinator.submitWorkItem(req);
    });
    shared.clock.now += 300_001;
    await second.drain();
    expect(after).toHaveLength(3);
    expect(before.map((req) => JSON.stringify(req))).toEqual(
      after.slice(0, 2).map((req) => JSON.stringify(req)),
    );
    expect(before.map((req) => digestOf(req.spawn?.inputs))).toEqual(
      after.slice(0, 2).map((req) => digestOf(req.spawn?.inputs)),
    );
    for (const req of after) {
      expect(req.spawn?.inputs).toEqual([binding]);
      expect(req.dedupeKey).toBe(spawnKey(id, "fan", req.spawn?.task ?? ""));
      expect(req.body).toBeUndefined();
      expect((await second.view(spawnedIds(req.dedupeKey).runId)).inputs).toEqual([binding]);
    }
    expect((await second.events()).filter((e) => e.type === "run.created")).toHaveLength(4);
    const uninterrupted = await world(authority());
    expect(await uninterrupted.submit({ workflow: "acme.parent", requester })).toBe(id);
    await uninterrupted.drain();
    const effectKeys = async (t: typeof second) =>
      (await t.events())
        .filter((e) => e.type === "effect.requested")
        .map((e) => e.payload.idempotencyKey)
        .sort();
    const recovered = await effectKeys(second);
    expect(new Set(recovered).size).toBe(3);
    expect(recovered).toEqual(await effectKeys(uninterrupted));
    expect((await second.checkLog()).matches).toBe(true);
  });
});

it("releases a restricted child's prepared PR only for the approved bytes and destination", async () => {
  const source = authority(() => ({
    ...facts,
    restrictedOutputsEnforced: true,
    binding: { ...binding, classification: "restricted" },
  }));
  let approved = false;
  const sent: string[] = [];
  const destination = "acme/dev/pulls";
  const output = new TextEncoder().encode("fixture PR");
  const t = await world(source, storage(), false, {
    prepare: async (req) => ({
      destination,
      bytes: output,
      submit: async () => {
        sent.push(req.runId);
        return { ok: true, result: { number: 1 } };
      },
    }),
    decision: async (q) =>
      approved &&
      q.sourceHash === binding.sourceHash &&
      q.derivativeHash === binding.hash &&
      q.outputHash === hashBytes(output) &&
      q.destination === destination
        ? { ...q, purpose: "declassify", actor: requester, canReadSource: true }
        : undefined,
  });
  const id = await t.submit({ workflow: "acme.parent", requester });
  await t.drain();
  const kid = spawnedIds(spawnKey(id, "fan", "one")).runId;
  expect(sent).toEqual([]);
  expect(
    (await t.events(kid))
      .filter((e) => e.type === "effect.failed")
      .some((e) => e.payload.error.code === "publication_refused"),
  ).toBe(true);
  approved = true;
  expect((await t.act(kid, { kind: "retry" }, requester)).ok).toBe(true);
  await t.drain();
  expect(sent).toEqual([kid]);
  expect((await t.view(kid)).status).toBe("succeeded");
});

it("drives the SRE pack through typed gates, runbook verification and the approved dev spawn", async () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const repo = await mkdtemp(join(tmpdir(), "sf-p4-sre-pack-"));
  const docs = await (async () => {
    try {
      const installed = join(repo, ".factory");
      await cp(join(root, "packages/cli/test/fixtures/valid-minimal/.factory"), installed, {
        recursive: true,
      });
      execFileSync(process.execPath, [
        join(root, "packages/cli/src/bin.ts"),
        "pack",
        "add",
        join(root, "packs/sre"),
        "--dir",
        repo,
      ]);
      return readFactoryDir(installed);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  })();
  if (!docs.ok) throw Error(JSON.stringify(docs.error));
  const fx = scriptedEffectors();
  const compiled = await compileFactory(docs.value, {
    loadAgent,
    effectors: [...fx.map((e) => e.name), "runbook.exec"],
  });
  if (!compiled.ok) throw Error(JSON.stringify(compiled.error));
  for (const failed of ["investigate", "propose", "sanitize", undefined]) {
    const shared = storage();
    const executor = scriptedExecutor({ blobs: shared.blobs });
    const policies = simpleApprovalPolicies({ approvers: [reviewer] });
    const t = await setup({
      ...shared,
      factory: compiled.value,
      specsFrom: "sre.investigate",
      effectors: [
        ...fx,
        {
          name: "runbook.exec",
          guarantee: "idempotent",
          requiresApproval: true,
          apply: async () => ({ ok: true, result: { applied: true } }),
        },
      ],
      gatesByStage: failed ? { [failed]: Array(8).fill("failed") } : {},
      approvals: {
        ...policies,
        open: (arg) =>
          policies.open({
            ...arg,
            policy: { ...arg.policy, approvers: { static: ["user:" + reviewer.id] } },
          }),
      },
      engine: {
        handoffs: authority((_scope, decl) => ({
          ...facts,
          binding: {
            ...binding,
            name: decl.name,
            type: decl.type,
            schemaDigest: decl.schemaDigest,
          },
          validated: { ...facts.validated, schemaDigest: decl.schemaDigest },
        })),
      },
      scheduler: {
        executor: {
          run: async (req, hooks) => {
            const r = await executor.run(req, hooks);
            if (r.kind === "submitted")
              for (const a of r.artifacts) {
                const data =
                  a.name === "hypotheses"
                    ? '{"confidence":"high","needs_code_fix":true}'
                    : a.name === "reproduction"
                      ? text
                      : undefined;
                if (data)
                  Object.assign(a, {
                    hash: await shared.blobs.put(data, "application/json"),
                    mediaType: "application/json",
                    sizeBytes: data.length,
                  });
              }
            return r;
          },
        },
      },
    });
    const id = await t.submit({ workflow: "sre.investigate@3" });
    for (let i = 0; i < 3; i++) {
      await t.drain();
      if ((await t.view(id)).status !== "awaiting_approval") break;
      expect((await t.decide(id, "approve")).ok).toBe(true);
    }
    const events = await t.events(id);
    if (failed) {
      expect((await t.view(id)).status).toBe("blocked");
      expect(
        events
          .filter((e) => e.type === "gate.result_recorded")
          .some((e) => e.payload.stage.id === failed && e.payload.result === "fail"),
      ).toBe(true);
      expect(
        events.filter((e) => e.type === "approval.requested").map((e) => e.payload.stage.id),
      ).toEqual(failed === "sanitize" ? ["approve"] : []);
    } else {
      expect(
        events
          .filter((e) => e.type === "gate.result_recorded")
          .map((e) => [e.payload.gate, e.payload.result]),
      ).toEqual([
        ["citations_resolve", "pass"],
        ["dry_run", "pass"],
        ["slo_recovered", "pass"],
        ["secret_scan", "pass"],
      ]);
      expect(
        events.filter((e) => e.type === "approval.requested").map((e) => e.payload.stage.id),
      ).toEqual(["approve", "release"]);
      expect(
        events.filter((e) => e.type === "spawn.planned").map((e) => e.payload.stage.id),
      ).toEqual(["fix"]);
    }
  }
}, 30_000);

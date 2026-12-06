import { join } from "node:path";
import { approvalPolicies } from "@agentrail/approvals";
import { type ApplyEvidence, createApplyGrantBroker } from "@agentrail/broker";
import {
  createDevOpsGateEvaluator,
  createTerraformApplyEffector,
  type PlanTools,
  planDigest,
} from "@agentrail/effectors";
import { directoryBlobStore } from "@agentrail/verify";
import { digestOf, type TeamPolicyView } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { type Stack, start, user } from "./stack.ts";
import { compile, install } from "./workspace.ts";

it("reopens SQLite in the closed window and issues a 60s grant for one IAM saved-plan apply", async () => {
  const w = await install(),
    blobs = directoryBlobStore(join(w.repo, "blobs"));
  const begin = Date.UTC(2026, 11, 1),
    clock = { now: begin },
    opens = begin + 60000;
  const api = "api.provider.test",
    sha = digestOf("provider bytes");
  const binary = Uint8Array.of(8, 1, 6),
    binaryHash = planDigest(binary);
  const provider = "registry.terraform.io/test/cloud";
  const resource = { mode: "managed", type: "iam_role", provider_config_key: "cloud" };
  const renderPlan = (resourceEntry: object) =>
    JSON.stringify({
      format_version: "1.2",
      configuration: {
        provider_config: { cloud: { full_name: provider, version_constraint: "1.2.3" } },
        root_module: { resources: [resourceEntry] },
      },
    });
  const json = renderPlan(resource);
  const deniedJson = renderPlan({ ...resource, provisioners: [{ type: "local-exec" }] });
  const deniedBinary = Uint8Array.of(8, 1, 7);
  const jsonHash = planDigest(json),
    target = {
      account: "fixture",
      workspace: "staging",
      base: "main-1",
      state: "lineage-1",
      module_lock: sha,
      provider_lock: sha,
    };
  const manifest = {
      ...target,
      binary_hash: binaryHash,
      json_hash: jsonHash,
      resources_deleted: 0,
      touches_iam: true,
    },
    planHash = digestOf(manifest);
  const tools: PlanTools = {
    locks: { modules: {}, providers: { [provider]: { version: "1.2.3", digest: sha } } },
    monthlyBudgetUsd: 100,
    async run(argv, files) {
      if (argv[0] === "terraform") {
        if (planDigest(files["saved.tfplan"]!) === planDigest(deniedBinary))
          return { code: 0, stdout: deniedJson };
        expect(files["saved.tfplan"]).toEqual(binary);
        return { code: 0, stdout: json };
      }
      const outputs: Record<string, unknown> = {
        conftest: [{ filename: "evidence.json", namespace: "main", successes: 4 }],
        checkov: {
          check_type: "terraform_plan",
          summary: { failed: 0, parsing_errors: 0 },
          results: { failed_checks: [] },
        },
        infracost: { currency: "USD", totalMonthlyCost: "10" },
      };
      return { code: 0, stdout: JSON.stringify(outputs[argv[0]!]) };
    },
  };
  let rejectOpa = true;
  const gate = createDevOpsGateEvaluator(async () => ({
    binary: rejectOpa ? deniedBinary : binary,
    binaryHash: rejectOpa ? planDigest(deniedBinary) : binaryHash,
    jsonHash: rejectOpa ? planDigest(deniedJson) : jsonHash,
    tools,
  }));
  const policy = {
    apiVersion: "factory/v1beta1",
    kind: "TeamPolicy",
    spec: { floors: { calendar_protection: { "devops.apply": "changes" } } },
  } as const;
  const floor: TeamPolicyView = { version: 1, policy, digest: digestOf(policy) };
  const compiled = await compile(w.dir, w.docs, {
    teamPolicy: floor,
    effectClass: (name) => (name === "terraform.apply" ? "devops.apply" : "forge.publish"),
  });
  if (!compiled.ok) throw Error(JSON.stringify(compiled.error));
  let stack: Stack, evidence: ApplyEvidence | undefined;
  const grants: number[] = [],
    applied: string[][] = [];
  const broker = createApplyGrantBroker({
    directory: w.repo,
    now: () => clock.now,
    observe: () => evidence,
    issue: async (scope) => {
      grants.push(scope.expiresAt);
      return "test-token-apply";
    },
    revoke: async () => {},
  });
  const effector = createTerraformApplyEffector({
    verifier: tools,
    current: async () => target,
    read: async (hash) => (hash === binaryHash ? binary : (await blobs.get(hash))?.content),
    broker: {
      lookup: async (intent) => {
        const r = await stack.engine.view(intent.runId),
          a = Object.values(r!.approvals).find((x) => x.status === "satisfied")!;
        const wait = (await stack.history())
          .filter((e) => e.type === "wait.completed")
          .find((e) => e.payload.runId === intent.runId);
        const coordinates = { ...target, moduleLock: sha, providerLock: sha, binaryHash, jsonHash };
        const people = Object.fromEntries(
          ["platform1", "platform2", "security", r!.workItem.requester.id].map((id) => [
            id,
            { id, roles: id.startsWith("platform") ? ["platform"] : [id] },
          ]),
        );
        const rows = (await stack.history())
          .filter((e) => e.type === "gate.result_recorded")
          .filter((e) => e.payload.runId === intent.runId && e.payload.result === "pass");
        const receipts = await Promise.all(
          rows.map(async ({ payload }) => {
            const blob = await blobs.get(payload.evidence[0]!.hash);
            if (!blob) throw Error("Missing saved-plan receipt");
            const receipt = JSON.parse(new TextDecoder().decode(blob.content));
            if (receipt.name !== payload.gate) throw Error("Wrong gate receipt");
            return {
              name: receipt.name,
              planHash: payload.artifactHash,
              binaryHash: receipt.binaryHash,
              jsonHash: receipt.jsonHash,
            };
          }),
        );
        evidence = {
          channel: "terraform.apply",
          runId: intent.runId,
          stage: intent.stage,
          plan: { ...coordinates, planHash },
          live: coordinates,
          gates: receipts,
          requester: r!.workItem.requester.id,
          contributors: [],
          people,
          approvals: a.decisions
            .filter((d) => d.decision === "approve")
            .map((d) => ({
              actor: d.actor.id,
              planHash: a.bindsTo[0]!.hash,
              binaryHash,
              jsonHash,
            })),
          touchesIam: manifest.touches_iam,
          scope: { effect: "terraform.apply", runId: intent.runId, stage: intent.window, planHash },
          calendar: {
            name: "changes",
            version: "v1",
            observedAt: clock.now,
            inWindow:
              wait?.payload.resolution === "calendar" &&
              clock.now >= opens &&
              clock.now < opens + 60000,
          },
          overrideRole: "oncall",
          providerApis: [api],
          sandbox: { hosts: [api], transport: "https:443", defaultDeny: true },
        };
        return broker.lookup(intent);
      },
      submit: broker.submit,
    },
    run: async (argv, files) => {
      expect(files["saved.tfplan"]).toEqual(binary);
      applied.push([...argv]);
    },
  });
  const restart = () =>
    start({
      ...w,
      factory: compiled.value,
      clock,
      blobs,
      domains: { extra: [gate] },
      effectors: [effector],
      output: () =>
        rejectOpa
          ? {
              ...manifest,
              binary_hash: planDigest(deniedBinary),
              json_hash: planDigest(deniedJson),
            }
          : manifest,
      verifier: {
        provider: async () => ({
          exec: async () => {
            throw Error("unexpected command");
          },
          readFile: async () => null,
          dispose: async () => {},
        }),
      },
      engine: {
        teamPolicy: { view: () => floor },
        calendars: {
          read: () => ({
            version: "v1",
            windows: [
              { start: new Date(opens).toISOString(), end: new Date(opens + 60000).toISOString() },
            ],
          }),
        },
        approvals: approvalPolicies({
          cel: (expr) =>
            expr === "plan.touches_iam"
              ? { ok: true, value: manifest.touches_iam }
              : { ok: false, code: "eval_error", message: "Unknown predicate" },
        }),
      },
      scheduler: {
        resolverInputs: async () => ({
          teams: { platform: [user("platform1"), user("platform2")], security: [user("security")] },
        }),
      },
    });
  stack = await restart();
  try {
    const denied = await stack.submit("devops.plan-apply", "denied");
    await stack.scheduler.drain();
    expect((await stack.engine.view(denied))?.current).toMatchObject({
      kind: "blocked",
      gate: "opa",
    });
    rejectOpa = false;
    const id = await stack.submit("devops.plan-apply", "allowed");
    await stack.scheduler.drain();
    for (const actor of ["platform1", "platform2", "security"]) await stack.approve(id, actor);
    await stack.scheduler.drain();
    expect((await stack.engine.view(id))?.activeWait?.stage.id).toBe("window");
    expect(grants).toEqual([]);
    await stack.close();
    stack = await restart();
    clock.now = opens;
    await stack.scheduler.drain();
    expect((await stack.engine.view(id))?.status).toBe("succeeded");
    expect(grants).toEqual([opens + 60000]);
    expect(applied).toEqual([["terraform", "apply", "saved.tfplan"]]);
    expect((await stack.engine.core.replay()).matches).toBe(true);
  } finally {
    await stack.close();
    await w.close();
  }
});

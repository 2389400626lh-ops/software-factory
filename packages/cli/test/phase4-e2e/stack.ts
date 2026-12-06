import { join } from "node:path";
import { approvalPolicies } from "@agentrail/approvals";
import type { FactoryEvent, Principal } from "@agentrail/contracts";
import { createMemoryGateCache } from "@agentrail/gates";
import { createGitHubClient, staticToken } from "@agentrail/github";
import { coreSource, createApp } from "@agentrail/server";
import { openSqlite } from "@agentrail/store";
import {
  buildEvaluators,
  createGatePassRunner,
  type DomainEvaluatorsInput,
  type GatePassRunnerDeps,
} from "@agentrail/verify";
import {
  type AgentStageExecutor,
  type AgentStageRequest,
  type BlobStore,
  type CompiledFactory,
  canonical,
  createCoordinator,
  createScheduler,
  type Effector,
  type GatePassRequest,
  type ProducedArtifact,
  type SchedulerOptions,
  SIMULATED,
  scriptedExecutor,
  simpleBudgetPolicy,
  type WorkflowEngineOptions,
  workflowEngine,
} from "@agentrail/workflow";
import { sqlite } from "./workspace.ts";

export const user = (id: string): Principal => ({ kind: "user", id });
export const git = createGitHubClient({
  baseUrl: "https://forge.invalid",
  tokenProvider: staticToken("test-token-offline"),
  maxRetries: 0,
  fetch: async () => {
    throw Error("Unexpected forge read");
  },
});
type Options = {
  pass?: (
    req: GatePassRequest,
  ) => Promise<Pick<GatePassRunnerDeps, "evaluators" | "verifier" | "cache">>;
  repo: string;
  factory: CompiledFactory;
  blobs: BlobStore;
  clock: { now: number };
  output: (req: AgentStageRequest, artifact: ProducedArtifact) => unknown;
  domains: DomainEvaluatorsInput;
  effectors: Effector[];
  engine?: Partial<WorkflowEngineOptions>;
  scheduler?: Partial<SchedulerOptions>;
  verifier?: GatePassRunnerDeps["verifier"];
  changes?: GatePassRunnerDeps["changes"];
};
export async function start(o: Options) {
  const store = await openSqlite(sqlite, join(o.repo, "journal.sqlite"));
  const engine = workflowEngine({
    store,
    node: "fixture",
    blobs: o.blobs,
    approvals: approvalPolicies(),
    budget: simpleBudgetPolicy(),
    effectors: o.effectors,
    identity: { owner: SIMULATED.owner, agent: SIMULATED.agent },
    clock: () => o.clock.now,
    ...o.engine,
  });
  const history = async () => (await engine.core.history()) as FactoryEvent[];
  const base = scriptedExecutor({ blobs: o.blobs });
  const executor: AgentStageExecutor = {
    async run(req, hooks) {
      const result = await base.run(req, hooks);
      if (result.kind !== "submitted") return result;
      for (const artifact of result.artifacts) {
        const output = o.output(req, artifact);
        if (output === undefined) continue;
        const bytes = new TextEncoder().encode(canonical(output));
        Object.assign(artifact, {
          hash: await o.blobs.put(bytes, "application/json"),
          sizeBytes: bytes.length,
          mediaType: "application/json",
        });
      }
      return result;
    },
  };
  const deps: GatePassRunnerDeps = {
    cache: createMemoryGateCache(),
    blobs: o.blobs,
    evaluators: buildEvaluators({ github: git, domains: o.domains }),
    ...(o.verifier && { verifier: o.verifier }),
    changes: o.changes ?? {
      stats: async () => undefined,
      read: async () => {
        throw Error("Unexpected git pass");
      },
    },
    plan: async (id) => {
      const run = await engine.view(id);
      const config = run && engine.config(run.configDigest);
      if (!config) throw Error("Missing pinned configuration");
      return { ok: true, value: { gates: config.gates, runners: config.runners } };
    },
    runEvents: async (id) => (await history()).filter((e) => e.stream === "run:" + id),
    record: engine.recordGateEvents,
  };
  const gates = createGatePassRunner(deps);
  const perPass = o.pass;
  if (perPass)
    gates.run = async (req, signal) =>
      createGatePassRunner({ ...deps, ...(await perPass(req)) }).run(req, signal);
  const scheduler = createScheduler({
    engine,
    executor,
    gates,
    effectors: o.effectors,
    workerId: "fixture",
    resolveRepo: async (slug) => ({
      ok: true,
      value: {
        cloneUrl: "https://forge.invalid/" + slug,
        baseRef: "main",
        baseSha: "a".repeat(40),
      },
    }),
    gatePassInputs: (run) => ({
      artifacts: {
        read: async (binding) => {
          const a = run.artifacts[binding.name];
          const pin = engine.config(run.configDigest)?.definition.spec.artifacts?.[binding.name]
            ?.schema_digest;
          if (
            !a ||
            a.hash !== binding.hash ||
            a.type !== binding.type ||
            (pin && pin !== binding.schemaDigest)
          )
            return null;
          return (await o.blobs.get(a.hash))?.content ?? null;
        },
      },
    }),
    onError: (e) => {
      throw e;
    },
    ...o.scheduler,
  });
  const coordinator = createCoordinator({
    engine,
    scheduler,
    factory: o.factory,
    estimator: {
      estimate: () => ({
        usd: { low: 0, expected: 1, high: 2 },
        minutes: { low: 1, expected: 2, high: 3 },
        basis: { kind: "prices", note: "fixture" },
        byStage: [],
      }),
    },
  });
  const source = await coreSource(store, { readOnly: true, pollMs: 0 });
  const post = async (me: Principal, path: string, body: unknown) => {
    const app = createApp({
      source,
      coordinator,
      me,
      version: "fixture",
      port: () => 7347,
      actionChannel: "web",
    });
    try {
      const res = await app.fetch(
        new Request("http://127.0.0.1:7347" + path, {
          method: "POST",
          headers: {
            host: "127.0.0.1:7347",
            origin: "http://127.0.0.1:7347",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      );
      if (res.status !== 202) throw Error(await res.text());
      return await res.json();
    } finally {
      app.closeStreams();
    }
  };
  return {
    engine,
    scheduler,
    coordinator,
    source,
    history,
    async submit(workflow: string, key = workflow) {
      const result = (await post(SIMULATED.requester, "/api/v0/work-items", {
        workflow,
        title: key,
        repo: "acme/app",
      })) as { runId: string };
      return result.runId;
    },
    async approve(id: string, actor: string) {
      await source.sync();
      const run = await engine.view(id);
      const approval = Object.values(run?.approvals ?? {}).find((a) => a.status === "open");
      if (!approval)
        throw Error(
          "No open approval: " +
            JSON.stringify({ status: run?.status, current: run?.current, passes: run?.passes }),
        );
      await post(user(actor), `/api/v0/runs/${id}/actions`, {
        kind: "decide",
        decision: "approve",
        bindsTo: approval.bindsTo,
        approvalId: approval.approvalId,
        comment: "Reviewed pinned evidence",
      });
      return approval;
    },
    async close() {
      await source.close();
      await store.close();
    },
  };
}
export type Stack = Awaited<ReturnType<typeof start>>;

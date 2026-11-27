/**
 * P2-R3a H6: a workflow whose agents are all fanout branches. Its branches' agent gets the model
 * grant its stages need, through the production token minting (a local attempt's run token, and a
 * team lease's token), against a fake provider; and its pool is one `factory up` discovers.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultHarnessModel } from "@agentrail/agent-stage";
import {
  type AgentStageRequest,
  type CompiledWorkflow,
  compileFactory,
  type FactoryDocument,
} from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentLoader } from "../src/agent-loader.ts";
import { agentPools } from "../src/up-agents.ts";
import { laneExecutor } from "../src/up-executor.ts";
import {
  agentStagesOf,
  type ModelProxy,
  startModelProxy,
  workflowModels,
} from "../src/up-model-proxy.ts";
import type { AgentSandboxes } from "../src/up-sandboxes.ts";

let dir = "";
const opened: ModelProxy[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p2-f56-fanout-"));
});
afterEach(async () => {
  for (const proxy of opened.splice(0)) await proxy.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The model a Claude Code agent uses when nothing names one. */
const CLAUDE = defaultHarnessModel("claude-code") as string;

/** A factory whose one workflow is a fanout, and whose one pool only that workflow uses. */
async function fanoutOnly(): Promise<{ workflow: CompiledWorkflow; docs: FactoryDocument[] }> {
  const docs: FactoryDocument[] = [
    {
      file: ".factory/factory.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "Factory",
        metadata: { name: "acme" },
        spec: {
          pools: { branches: { providers: [{ type: "docker", isolation: "container" }] } },
          routing: [{ default: "branches" }],
          defaults: { runner: "default", harness: "claude-code" },
        },
      },
    },
    {
      file: ".factory/runners/default.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "Runner",
        metadata: { name: "default" },
        spec: { verify_commands: { test: "true" } },
      },
    },
    {
      file: ".factory/workflows/search.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.search", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          gates: { tests: { kind: "command", run: "true", enforcement: "hard_mandatory" } },
          stages: [
            {
              id: "generate",
              kind: "fanout",
              width: 2,
              stage: {
                kind: "agent",
                agent: "implement",
                permissions: "workspace_write",
                outputs: ["change"],
              },
              gates: ["tests"],
              select: { strategy: "best_by", by: "-diff.lines" },
            },
          ],
        },
      },
    },
  ];
  const compiled = await compileFactory(docs, { loadAgent: agentLoader(join(dir, ".factory")) });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  const workflow = compiled.value.workflows[0];
  if (!workflow) throw new Error("no workflow");
  // The fanout is the only stage: no top-level agent stage can mask the branch's model.
  expect(workflow.definition.spec.stages.map((s) => s.kind)).toEqual(["fanout"]);
  return { workflow, docs };
}

/** A fake provider that counts the calls reaching it. */
function provider() {
  let calls = 0;
  const fetch = (async () => {
    calls++;
    return Response.json({ usage: { input_tokens: 1, output_tokens: 1 } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls: () => calls };
}

async function proxyWith(fetch: typeof globalThis.fetch, leaseFile?: string) {
  const proxy = await startModelProxy({
    env: { ANTHROPIC_API_KEY: "test-token-anthropic" },
    fetch,
    ...(leaseFile ? { leaseFile, live: async () => true } : {}),
  });
  opened.push(proxy);
  return proxy;
}

/** A model request with the run's token, for the branches' model. */
const ask = (proxy: ModelProxy, token: string) =>
  fetch(`${proxy.url}/anthropic/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": token },
    body: JSON.stringify({ model: CLAUDE.split("/")[1], max_tokens: 10, messages: [] }),
  });

describe("a workflow whose agents are all fanout branches", () => {
  it("names its branches' agent and model", async () => {
    const { workflow } = await fanoutOnly();
    expect(agentStagesOf(workflow)).toEqual([
      expect.objectContaining({ id: "generate", kind: "agent", agent: "implement" }),
    ]);
    expect(workflowModels(workflow)).toEqual([CLAUDE]);
  });

  it("gets a local attempt's run token that may call the branches' model", async () => {
    const { workflow } = await fanoutOnly();
    const upstream = provider();
    const proxy = await proxyWith(upstream.fetch);
    // The production path of a solo attempt: laneExecutor mints the run's token for its lane.
    let runToken: string | undefined;
    const sandboxes: AgentSandboxes = {
      types: ["docker"],
      async open(context) {
        runToken = context.runToken;
        return { ok: false, error: { code: "unavailable", message: "no box in this test" } };
      },
    };
    const executor = laneExecutor({
      sandboxes,
      tokens: proxy.tokens,
      modelProxyUrl: proxy.url,
      runConfig: async () => ({ limits: {}, workflow }),
      deps: {} as never,
    });
    const request = {
      runId: "r_fanout",
      stage: { id: "generate", attempt: 1, branch: "b1" },
      pool: "branches",
    } as unknown as AgentStageRequest;
    const outcome = await executor.run(request, {
      signal: new AbortController().signal,
      heartbeat: async () => true,
      heartbeatMs: 60_000,
    });
    expect(outcome).toMatchObject({ kind: "failed", error: { code: "unavailable" } });
    if (!runToken) throw new Error("no run token reached the lane");
    const answer = await ask(proxy, runToken);
    expect(answer.status).toBe(200);
    expect(upstream.calls()).toBe(1);
  });

  it("gets a team lease's token that may call the branches' model", async () => {
    const { workflow } = await fanoutOnly();
    const upstream = provider();
    const proxy = await proxyWith(upstream.fetch, join(dir, "model-leases.json"));
    const at = Date.now();
    const minted = await proxy
      .leaseTokens({ runConfig: async () => ({ limits: {}, workflow }) })
      .mint({
        id: "mt:r_fanout:generate:1:b1",
        runId: "r_fanout",
        leaseId: "r_fanout:generate:1:b1",
        expiresAt: at + 60_000,
        cap: at + 600_000,
      });
    if (!minted.ok) throw new Error(minted.error.message);
    expect((await ask(proxy, minted.value.token)).status).toBe(200);
    expect(upstream.calls()).toBe(1);
  });

  it("has its own pool discovered", async () => {
    const { docs } = await fanoutOnly();
    // Without the built-in template, whose agent stages would discover every pool anyway.
    const compiled = await compileFactory(docs, {
      loadAgent: agentLoader(join(dir, ".factory")),
      builtins: false,
    });
    if (!compiled.ok) throw new Error("doesn't compile");
    expect([...agentPools(compiled.value).keys()]).toEqual(["branches"]);
  });
});

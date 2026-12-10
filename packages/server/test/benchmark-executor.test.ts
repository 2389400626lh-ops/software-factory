import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { agentLoader } from "@agentrail/agent-stage";
import { API_VERSION, type TeamPolicy } from "@agentrail/contracts";
import type { BenchmarkReport } from "@agentrail/evals";
import { compileFactory, digestOf, readFactoryDir, simulate } from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, LOCAL_OWNER, memorySource } from "../src/index.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "sf-benchmark-executor-"));
  roots.push(root);
  const factoryRoot = join(root, ".factory");
  const write = (file: string, content: string) => {
    const path = join(factoryRoot, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  write(
    "factory.yaml",
    `apiVersion: ${API_VERSION}
kind: Factory
metadata: { name: acme }
spec:
  pools:
    local:
      providers: [{ type: docker, isolation: container }]
  routing: [{ default: local }]
  defaults: { runner: default }
`,
  );
  write(
    "runners/default.yaml",
    `apiVersion: ${API_VERSION}
kind: Runner
metadata: { name: default }
spec:
  environment: { image: node:24 }
  verify_commands: { test: bun test }
`,
  );
  write(
    "workflows/benchmark.yaml",
    `apiVersion: ${API_VERSION}
kind: WorkflowTemplate
metadata: { name: acme.benchmark, domain: software, version: 1 }
spec:
  defaults: { limits: { max_cost_usd: 1 } }
  artifacts:
    draft: { type: text/spec }
    change: { type: git/change }
  gates:
    acme_tests: { kind: command, run: 'exit 1', timeout: 1m, enforcement: hard_mandatory }
  stages:
    - { id: plan, kind: agent, outputs: [draft] }
    - { id: implement, kind: agent, outputs: [change], gates: [acme_tests] }
`,
  );
  write(
    "routers/acme-tier.yaml",
    `apiVersion: ${API_VERSION}
kind: ModelRouter
metadata: { name: acme-tier }
spec:
  strategy: rules
  default: { model: openai/economy }
  rules:
    - id: costly_plan
      when: "stage.id == 'plan'"
      target: { model: openai/premium, harness: codex }
`,
  );
  const suite = (
    workflow = "acme.benchmark@1",
    expectation = "pass",
    sourceRun = "",
  ) => `apiVersion: ${API_VERSION}
kind: BenchmarkSuite
metadata: { name: acme }
spec:
  workflow: ${workflow}
  variants:
    - id: one
      model: openai/economy
    - id: two
      router: acme-tier
  cases:
    - id: acme-case
      title: Fix Acme parser
      repo: acme/app
      ${sourceRun}
      expected_gates: { acme_tests: ${expectation} }
`;
  write("benchmarks/acme.yaml", suite());
  return { root, factoryRoot, write, suite };
}

const origin = "http://127.0.0.1:43110";
const headers = { host: "127.0.0.1:43110", origin };

function app(root: string, options: Partial<Parameters<typeof createApp>[0]> = {}) {
  return createApp({
    source: memorySource(),
    version: "0.2.0",
    me: LOCAL_OWNER,
    port: () => 43110,
    benchmarks: {
      factoryDir: root,
      prices: {
        "openai/economy": { inputPerMTok: 1, outputPerMTok: 1 },
        "openai/premium": { inputPerMTok: 10, outputPerMTok: 10 },
      },
    },
    ...options,
  });
}

const run = (server: ReturnType<typeof app>) =>
  server.fetch(new Request(`${origin}/api/v0/benchmarks/acme/run`, { method: "POST", headers }));

describe("workflow benchmark executor", () => {
  it("uses compiled routing rules and the workflow budget to determine which gates are reached", async () => {
    const { root } = workspace();
    const server = app(root);
    const response = await run(server);
    expect(response.status).toBe(200);
    const report = (await response.json()) as BenchmarkReport;
    expect(report).toMatchObject({
      executionMode: "simulated",
      variants: [
        {
          id: "one",
          qualityScore: 1,
          medianCostUsd: 0.312,
          medianHumanReviewMs: null,
          cases: [
            {
              gateResults: { acme_tests: "pass" },
              simulation: {
                status: "succeeded",
                inputTokens: 300_000,
                outputTokens: 12_000,
                assumedGates: ["acme_tests"],
              },
            },
          ],
        },
        {
          id: "two",
          qualityScore: 0,
          medianCostUsd: 1.56,
          cases: [
            {
              gateResults: {},
              simulation: {
                status: "blocked",
                reason: "budget_exceeded",
                inputTokens: 150_000,
                outputTokens: 6_000,
                path: [{ stage: { id: "plan" }, kind: "agent" }],
              },
            },
          ],
        },
      ],
    });
    expect(report.variants[0]?.cases[0]?.simulation?.path.map((s) => s.stage.id)).toEqual([
      "plan",
      "implement",
    ]);
    expect(report.variants[0]?.medianLatencyMs).toBeGreaterThan(0);

    const detail = await server.fetch(new Request(`${origin}/api/v0/benchmarks/acme`, { headers }));
    expect(await detail.json()).toMatchObject({ report });
  });

  it("does not make a skipped gate match an expected failure", async () => {
    const { root, write, suite } = workspace();
    write("benchmarks/acme.yaml", suite("acme.benchmark@1", "fail"));
    const response = await run(app(root));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      variants: [
        { qualityScore: 0, cases: [{ gateResults: { acme_tests: "pass" } }] },
        { qualityScore: 0, cases: [{ gateResults: {}, passed: false }] },
      ],
    });
  });

  it("reports missing workflows and source runs without publishing a benchmark report", async () => {
    const { root, write, suite } = workspace();
    const server = app(root);
    write("benchmarks/acme.yaml", suite("acme.missing@1"));
    const missing = await run(server);
    expect(missing.status).toBe(422);
    expect(await missing.text()).toContain("acme.missing@1");

    write("benchmarks/acme.yaml", suite("acme.benchmark@1", "pass", "source_run_id: r_missing"));
    const missingSource = await run(server);
    expect(missingSource.status).toBe(422);
    expect(await missingSource.text()).toContain("r_missing");

    const detail = await server.fetch(new Request(`${origin}/api/v0/benchmarks/acme`, { headers }));
    expect(await detail.json()).toMatchObject({ report: null });
  });

  it("replays recorded work inputs and gate failures, and labels evidence invalidated by an edited gate", async () => {
    const { root, factoryRoot, write, suite } = workspace();
    const workflowFile = "workflows/benchmark.yaml";
    const definition = readFileSync(join(factoryRoot, workflowFile), "utf8").replace(
      "    - { id: implement, kind: agent, outputs: [change], gates: [acme_tests] }",
      `    - id: implement
      kind: agent
      when: "work.source.type == 'github.issue' && has(work.labels) && 'parser' in work.labels"
      outputs: [change]
      gates: [acme_tests]`,
    );
    write(workflowFile, definition);
    const docs = readFactoryDir(factoryRoot);
    if (!docs.ok) throw new Error("Could not read the Acme fixture");
    const compiled = await compileFactory(docs.value, { loadAgent: agentLoader(factoryRoot) });
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
    const workflow = compiled.value.get("acme.benchmark", 1);
    if (!workflow) throw new Error("Could not compile the Acme workflow");
    const historical = await simulate(
      workflow,
      {
        title: "Acme parser regression",
        labels: ["parser"],
        repo: "acme/app",
        source: { type: "github.issue", externalId: "acme/app#42" },
      },
      { gates: [{ outcome: "failed", gate: "acme_tests" }] },
    );
    const source = memorySource(historical.events);
    expect((await source.getRun(historical.runId))?.workItem?.labels).toEqual(["parser"]);
    expect((await source.getRun(historical.runId))?.workItem?.source.type).toBe("github.issue");
    write(
      "benchmarks/acme.yaml",
      suite("acme.benchmark@1", "fail", `source_run_id: ${historical.runId}`),
    );
    const server = app(root, { source });
    const replayed = await run(server);
    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toMatchObject({
      variants: [
        {
          cases: [{ gateResults: { acme_tests: "fail" }, simulation: { assumedGates: [] } }],
        },
        { cases: [{ gateResults: {} }] },
      ],
    });

    write(workflowFile, definition.replace("exit 1", "exit 0"));
    const edited = await run(server);
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({
      variants: [
        {
          cases: [
            {
              gateResults: { acme_tests: "pass" },
              simulation: { assumedGates: ["acme_tests"] },
            },
          ],
        },
        { cases: [{ gateResults: {} }] },
      ],
    });
  });

  it("excludes incomplete cost estimates from value recommendations", async () => {
    const { root } = workspace();
    const response = await run(app(root, { benchmarks: { factoryDir: root } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      frontiers: { costVsQuality: [] },
      recommendations: { bestValue: null },
      variants: [
        { costComplete: false, cases: [{ costComplete: false }] },
        { costComplete: false, cases: [{ costComplete: false }] },
      ],
    });
  });

  it("applies the current team policy to variant overrides before execution", async () => {
    const { root } = workspace();
    const policy: TeamPolicy = {
      apiVersion: API_VERSION,
      kind: "TeamPolicy",
      spec: { allow: { harnesses: ["claude-code"] } },
    };
    const server = app(root, {
      benchmarks: {
        factoryDir: root,
        teamPolicy: async () => ({ version: 1, digest: digestOf(policy), policy }),
      },
    });
    const response = await run(server);
    expect(response.status).toBe(422);
    expect(await response.text()).toContain("codex");
  });

  it("keeps the injected executor and reports its explicitly configured live mode", async () => {
    const { root } = workspace();
    const server = app(root, {
      benchmarks: {
        factoryDir: root,
        executionMode: "live",
        execute: ({ benchCase }) => ({
          gateResults: benchCase.expected_gates,
          costUsd: 2.5,
          latencyMs: 643,
          humanReviewMs: 26_000,
        }),
      },
    });
    const response = await run(server);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      executionMode: "live",
      variants: [{ medianCostUsd: 2.5, medianLatencyMs: 643, medianHumanReviewMs: 26_000 }, {}],
    });
  });
});

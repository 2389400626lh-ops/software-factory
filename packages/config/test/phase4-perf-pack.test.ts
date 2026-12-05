import { generateKeyPairSync } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { addPack, verifyPacks } from "@agentrail/config";
import { type StageInstance, validate } from "@agentrail/contracts";
import {
  type Change,
  createMemoryGateCache,
  createStaticBuiltins,
  digestOfSync,
  type GatePassSummary,
  resolveGate,
  runGatePass,
} from "@agentrail/gates";
import {
  createBenchRunner,
  createPerfEvaluator,
  holdoutClaims,
  interleavedOrder,
  type PerfPair,
  type PerfPlan,
} from "@agentrail/verifier";
import { buildEvidenceCard, memoryEvidenceSink } from "@agentrail/verify";
import {
  type CompiledWorkflow,
  compileFactory,
  dispatchGatePass,
  gitChangeHash,
  hashBytes,
  metricsOf,
  passGatesOf,
  rankCandidates,
  readFactoryDir,
  simulate,
} from "@agentrail/workflow";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parse } from "yaml";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const pack = join(root, "packs/perf");
const example = "examples/workflows/perf.optimize.yaml";
let repo: string;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "sf-p4-07-"));
  const runners = join(repo, ".factory", "runners");
  await mkdir(runners, { recursive: true });
  await copyFile(join(root, "examples/runners/default.yaml"), join(runners, "default.yaml"));
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

async function compile(rootDir: string, exampleDocument = false): Promise<CompiledWorkflow> {
  const tree = readFactoryDir(rootDir);
  if (!tree.ok) throw new Error(JSON.stringify(tree.error));
  const factory = await compileFactory(
    [
      ...tree.value.filter((doc) => !exampleDocument || !doc.file.endsWith("/perf.optimize.yaml")),
      {
        file: "fixture:pool",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "Pool",
          metadata: { name: "office-mac-mini" },
          spec: { providers: [{ type: "ssh", isolation: "vm" }], max_concurrent_runs: 1 },
        },
      },
      ...(exampleDocument
        ? [{ file: example, data: parse(await readFile(join(root, example), "utf8")) }]
        : []),
    ],
    {
      builtins: false,
      effectors: ["github.open_pull_request", "github.merge_pull_request"],
      loadAgent(name) {
        const meta = { name, description: "Offline performance fixture", harness: "claude-code" };
        return { ok: true, value: { meta, instructions: "Fixture", digest: digestOfSync(meta) } };
      },
    },
  );
  if (!factory.ok) throw new Error(JSON.stringify(factory.error, null, 2));
  const workflow = factory.value.get("perf.optimize", 1);
  if (!workflow) throw new Error("Missing perf.optimize@1");
  return workflow;
}

async function install() {
  const result = await addPack(repo, pack, async (staged) => {
    await compile(staged);
  });
  if (!result.ok) throw new Error(result.error);
  return compile(join(repo, ".factory"));
}

it("installs a pinned workflow and compiles the v1beta1 example to the same definition", async () => {
  const workflow = await install();
  expect(await verifyPacks(repo)).toMatchObject({
    ok: true,
    value: { packs: [{ name: "perf", version: "1" }] },
  });
  const yaml = await readFile(join(root, example), "utf8");
  expect(validate("WorkflowTemplate", parse(yaml))).toMatchObject({ ok: true });
  expect((await compile(join(repo, ".factory"), true)).pin).toEqual(workflow.pin);
  expect(workflow.definition.spec.stages.map(({ id }) => id)).toEqual([
    "frame",
    "frame_approval",
    "baseline",
    "search",
    "confirm",
    "publish",
    "review",
    "merge",
    "live",
  ]);
  const { search, generate } = searchStages(workflow);
  expect(search.max_iterations).toBe(6);
  expect(generate.width).toBe(6);
  expect(workflow.approvals.yardstick?.binds_to).toEqual(["bench_spec", "yardstick_change"]);
  expect(workflow.approvals.one).toMatchObject({
    binds_to: "candidate",
    require: { view_artifact: true },
  });
  for (const id of ["confirm", "publish", "merge"]) {
    expect(workflow.definition.spec.stages.find((stage) => stage.id === id)).toMatchObject({
      input: "candidate",
    });
  }
  const schema = await readFile(join(repo, ".factory/skills/perf/schemas/bench-spec.schema.json"));
  expect(workflow.definition.spec.artifacts?.bench_spec?.schema_digest).toBe(hashBytes(schema));
});

const hash = (label: string) => digestOfSync(label);
const baseSha = "b".repeat(40);
const runId = "r_PerfFixture";
const workItem = {
  id: "w_PerfFixture",
  title: "Reduce solver latency",
  source: { type: "github.issue" },
  requester: { kind: "user" as const, id: "requester" },
  domain: "software",
  createdAt: "2026-01-01T00:00:00Z",
};
const series = {
  aa: { id: "baseline", gate: "aa_noise" },
  selection: { id: "search.generate", gate: "quick_bench" },
  confirm: { id: "confirm", gate: "bench_compare" },
};

function searchStages(workflow: CompiledWorkflow) {
  const search = workflow.definition.spec.stages.find((stage) => stage.kind === "loop");
  const generate = search?.body.find((stage) => stage.kind === "fanout");
  if (!search || !generate?.select) throw new Error("Missing search fanout selection");
  return { search, generate, select: generate.select };
}

async function measurePass(
  workflow: CompiledWorkflow,
  mode: PerfPlan["mode"],
  headTick: number,
  attempt = 1,
  version = "solver-v1",
) {
  const stage: StageInstance = {
    id: series[mode].id,
    attempt,
    ...(mode === "selection" && { branch: "b1", iteration: 1 }),
  };
  const passRunId = attempt === 1 ? runId : `${runId}${attempt}`;
  const passId = `${passRunId}:${stage.id}:${attempt}`;
  const comparison = workflow.gates[series[mode].gate];
  if (!comparison || !("reps" in comparison) || !comparison.reps)
    throw new Error("Missing pinned repetitions");
  const reps = comparison.reps;
  const namespace = mode === "confirm" ? version : "public";
  const inputHashes = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, index) => hash(`${prefix}/${index}`));
  const selectionInputs = inputHashes("public", 50);
  const inputs = inputHashes(namespace, reps);
  const headSha = mode === "aa" ? baseSha : "c".repeat(40);
  const git = {
    repo: "fixture/solver",
    ref: "refs/heads/factory/perf",
    baseRef: "refs/heads/main",
    baseSha,
    headSha,
  };
  const artifactHash = gitChangeHash(git);
  const change = {
    artifactHash,
    repo: { slug: git.repo, url: "https://forge.example/fixture/solver.git" },
    base: { ref: git.baseRef, sha: baseSha },
    head: { ref: git.ref, sha: headSha },
    pullRequest: {
      number: 1,
      title: workItem.title,
      body: "",
      url: "https://forge.example/pr/1",
      draft: true,
    },
    files: [{ path: "src/solver.py", status: "modified", added: 5, removed: 2, binary: false }],
    author: { login: "fixture-agent", kind: "bot" },
    labels: [],
  } satisfies Change;

  const yardstick = {
    version: 1,
    benchmark: "bench/test_solve.py::large",
    metric: "wall_time",
    units: "ns",
    warmup: 3,
    seed: 5,
    reps: { aa: 50, selection: 10, confirm: 50 },
    harnessHash: hash("approved harness"),
    oracleHash: hash("approved corpus and fuzz oracle"),
    baselineHash: hash(baseSha),
    minimumEffect: { numerator: 3, denominator: 100 },
    guards: {
      peak_rss: { numerator: 10, denominator: 100 },
      suite_time: { numerator: 2, denominator: 100 },
    },
    publicDatasetHash: digestOfSync(selectionInputs),
    holdout: { version, datasetHash: digestOfSync(inputHashes(version, 50)) },
  };
  const plan: PerfPlan = {
    mode,
    passId,
    artifactHash,
    baselineHash: yardstick.baselineHash,
    candidateHash: hash(headSha),
    datasetHash: mode === "confirm" ? yardstick.holdout.datasetHash : yardstick.publicDatasetHash,
    inputs,
    reps: yardstick.reps[mode],
    seed: yardstick.seed,
    minimumEffect: yardstick.minimumEffect,
    guards: yardstick.guards,
    ...(mode === "confirm" && {
      holdout: { version, selectionDatasetHash: yardstick.publicDatasetHash, selectionInputs },
    }),
  };
  const bindings = {
    harnessHash: yardstick.harnessHash,
    oracleHash: yardstick.oracleHash,
    inputHash: plan.datasetHash,
    baselineHash: plan.baselineHash,
    candidateHash: plan.candidateHash,
    seed: plan.seed,
    measurementOrder: interleavedOrder(plan.seed, reps),
  };
  const pairs: PerfPair[] = inputs.map((inputHash, rep) => ({
    rep,
    passId,
    inputHash,
    baseOutput: hash(`correct output ${inputHash}`),
    headOutput: hash(`correct output ${inputHash}`),
    ticks: { base: 100 + (rep % 5), head: headTick + (rep % 5) },
    guards: {
      peak_rss: { base: 1000 + rep, head: 1040 + rep },
      suite_time: { base: 500 + rep, head: 505 + rep },
    },
  }));
  const bench = createBenchRunner({
    host: {
      pool: "office-mac-mini",
      hostId: `fixture-bench-${attempt}`,
      cores: [0],
      claim: async () => ({ release: async () => {} }),
      observe: async () => ({
        hardware: "fixture",
        cpu: "fixture",
        cores: [0],
        governor: "performance",
        os: "fixture",
        kernel: "fixture",
        imageDigest: hash("bench image"),
        toolchainDigest: hash("bench toolchain"),
      }),
    },
    ttlMs: 60_000,
    keyId: "fixture-bench",
    signingKey: generateKeyPairSync("ed25519").privateKey,
    open: async () => ({
      inputs: bindings,
      measurement: async () => bindings,
      workspace: {
        exec: async () => ({ reason: "exit", code: 0, stdout: "", stderr: "", durationMs: 1 }),
        readFile: async () => null,
        dispose: async () => {},
      },
    }),
  });

  const evidence = memoryEvidenceSink();
  const names = passGatesOf(workflow.definition.spec.stages, stage);
  let summary: GatePassSummary | undefined;
  let measured = 0;
  let fresh: true | undefined;
  const result = await dispatchGatePass(
    workflow,
    {
      async run(request, signal) {
        const lease = request.benchLease;
        if (!lease) throw new Error("Missing exclusive lease");
        const gates = await Promise.all(
          request.gates.map(async (name) => {
            const spec = workflow.gates[name];
            if (!spec) throw new Error(`Missing gate ${name}`);
            const resolved = await resolveGate(name, spec);
            if (!resolved.ok) throw new Error(resolved.error.message);
            return resolved.gate;
          }),
        );
        const pass = await runGatePass(
          { runId: passRunId, stage, passId, change, gates, benchLease: lease, trigger: "submit" },
          {
            evaluators: [
              ...createStaticBuiltins(),
              // The executor is a recorded fixture. No project command or model runs.
              {
                kinds: ["command"],
                tier: "execution",
                evaluate: async () => ({ result: "pass", summary: "Fixture build passed" }),
              },
              createPerfEvaluator(plan, {
                verify: async (proof) => bench.verify(proof, lease, bindings),
                claim: holdoutClaims(join(repo, "holdout-claims")),
                measure: async () => {
                  measured++;
                  return pairs;
                },
              }),
            ],
            verifier: async (candidate, options) => {
              fresh = options.fresh;
              const workspace = await bench.provider(candidate, options);
              // The fake launcher attests its input bindings. Observations are returned
              // by the trusted measurement callback after the evaluator charges the claim.
              await workspace.exec("base", { argv: ["recorded-bench-launch"] });
              return workspace;
            },
            evidence,
            cache: createMemoryGateCache(),
            reader: { patch: async () => "", readFile: async () => null },
            clock: { now: Date.now },
            emit: () => {},
            signal,
          },
        );
        if (!pass.ok) throw new Error(pass.error.message);
        summary = pass.summary;
        return { ok: true, value: { outcome: summary.outcome } };
      },
    },
    bench.placement,
    {
      runId: passRunId,
      stage,
      passId,
      gates: names,
      workItem,
      change: {
        name: mode === "aa" ? "yardstick_change" : "candidate",
        type: "git/change",
        hash: artifactHash,
        git,
      },
    },
    new AbortController().signal,
  );
  if (!result.ok || !summary) throw new Error(JSON.stringify(result));
  return { summary, change, evidence, pairs, plan, measured, fresh };
}

it("selects a genuine winner and puts the fresh holdout distributions and guards on its review card", async () => {
  const workflow = await install();
  const aa = await measurePass(workflow, "aa", 100);
  expect(aa.summary.rows).toEqual([
    expect.objectContaining({ result: "pass", summary: "Stable A/A" }),
  ]);

  const search = await measurePass(workflow, "selection", 75);
  expect(search.summary.outcome).toBe("satisfied");
  expect(search.summary.rows).toContainEqual(
    expect.objectContaining({ name: "differential_test", result: "pass" }),
  );
  const { select } = searchStages(workflow);
  const selected = rankCandidates(select, [
    {
      branch: "b1",
      artifactHash: search.change.artifactHash,
      metrics: metricsOf(Object.fromEntries(search.summary.rows.map((row) => [row.name, row]))),
    },
    {
      branch: "b2",
      artifactHash: hash("slower candidate"),
      metrics: { "quick_bench.speedup": 1.05 },
    },
  ]);
  expect(selected.kept[0]?.artifactHash).toBe(search.change.artifactHash);

  const confirm = await measurePass(workflow, "confirm", 80);
  expect(confirm.change.artifactHash).toBe(selected.kept[0]?.artifactHash);
  expect(confirm.fresh).toBe(true);
  expect(confirm.measured).toBe(1);
  expect(confirm.summary.outcome).toBe("satisfied");

  const card = await buildEvidenceCard({
    runId,
    workflow: { name: workflow.pin.name, version: workflow.pin.version },
    workItem: {
      id: workItem.id,
      title: workItem.title,
      externalId: "perf-1",
      url: "https://forge.example/issues/1",
      sourceType: workItem.source.type,
    },
    change: confirm.change,
    rows: confirm.summary.rows,
    verifiedAt: confirm.summary.completedAt,
    version: 1,
  });
  if (!card.ok) throw new Error(card.error);
  expect(card.card.approving[0]?.hash).toBe(search.change.artifactHash);
  for (const name of ["differential_test_holdout", "bench_compare", "guard_metrics"]) {
    const row = card.card.gates.find((gate) => gate.name === name);
    expect(row?.result).toBe("pass");
    const evidence = row?.evidence?.[0];
    if (!evidence) throw new Error(`Missing evidence for ${name}`);
    expect(evidence.kind).toBe("metrics");
    const bytes = confirm.evidence.blobs.get(evidence.hash);
    if (!bytes) throw new Error(`Missing evidence blob ${evidence.hash}`);
    expect(JSON.parse(new TextDecoder().decode(bytes))).toMatchObject({
      version: 1,
      plan: { mode: "confirm", holdout: { version: "solver-v1" } },
      proof: { manifest: { passId: confirm.plan.passId } },
      pairs: confirm.pairs,
    });
  }
});

it("rejects a selection-only winner on fresh held-out measurements", async () => {
  const workflow = await install();
  const selection = await measurePass(workflow, "selection", 70);
  expect(selection.summary.rows).toContainEqual(
    expect.objectContaining({
      name: "quick_bench",
      result: "pass",
      metrics: { speedup: expect.any(Number) },
    }),
  );
  const confirm = await measurePass(workflow, "confirm", 101);
  expect(confirm.fresh).toBe(true);
  expect(confirm.summary).toMatchObject({ outcome: "failed", blocking: ["bench_compare"] });
  expect(confirm.summary.rows).toContainEqual(
    expect.objectContaining({
      name: "bench_compare",
      result: "fail",
      summary: "Speedup below target",
    }),
  );
});

it("reports an unchanged candidate below the approved threshold", async () => {
  const workflow = await install();
  const search = await measurePass(workflow, "selection", 100);
  expect(search.summary.rows).toContainEqual(
    expect.objectContaining({
      name: "quick_bench",
      result: "fail",
      summary: "Speedup below target",
    }),
  );
  const confirm = await measurePass(workflow, "confirm", 100);
  expect(confirm.summary).toMatchObject({ outcome: "failed", blocking: ["bench_compare"] });
  expect(workflow.definition.spec.stages.find((stage) => stage.id === "confirm")).toMatchObject({
    on_fail: "no_op",
  });
});

it("charges one confirmation across competing workers and admits a new sealed version", async () => {
  const workflow = await install();
  const results = await Promise.all([
    measurePass(workflow, "confirm", 80, 1),
    measurePass(workflow, "confirm", 80, 2),
  ]);
  expect(results.map(({ summary }) => summary.outcome).sort()).toEqual(["failed", "satisfied"]);
  const rejected = results.find(({ summary }) => summary.outcome === "failed");
  expect(rejected?.measured).toBe(0);
  expect(rejected?.summary.rows).toContainEqual(
    expect.objectContaining({
      name: "bench_compare",
      result: "fail",
      summary: "Holdout version already consumed",
    }),
  );
  const rotated = await measurePass(workflow, "confirm", 80, 3, "solver-v2");
  expect(rotated.measured).toBe(1);
  expect(rotated.summary.outcome).toBe("satisfied");
});

it("confirms, publishes, reviews and merges the first generation winner after two regressions", async () => {
  const workflow = await install();
  const branchGates = Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => [
      "search.generate.b" + (i + 1),
      [1.5, 1.1, 1.07].map((speedup) => ({
        outcome: "satisfied" as const,
        metrics: { quick_bench: { speedup: speedup - i / 100 } },
      })),
    ]),
  );
  const run = await simulate(
    workflow,
    { title: "Speed up solver", repo: "acme/solver" },
    {
      branchGates,
      benchPlacement: {
        acquire: async (req) => ({
          ok: true,
          lease: {
            ...req,
            runner: "bench",
            exclusive: true,
            hostId: "fixture",
            leaseId: "fixture",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            release: async () => {},
          },
        }),
      },
    },
  );
  const completed = run.events.find((e) => e.type === "loop.completed");
  expect(completed?.payload).toMatchObject({ iterations: 3, stoppedBy: "until" });
  const winner = run.events.find((e) => e.type === "loop.iteration_completed")?.payload.best?.hash;
  expect(winner).toBeTruthy();
  expect(completed?.payload.best?.hash).toBe(winner);
  const confirm = run.events
    .filter((e) => e.type === "gate.pass_started")
    .find((e) => e.payload.stage.id === "confirm");
  expect(confirm?.payload.artifactHash).toBe(winner);
  const effects = run.events
    .filter((e) => e.type === "effect.requested")
    .filter((e) => ["publish", "merge"].includes(e.payload.stage.id));
  expect(effects.map((e) => e.payload.artifactHash)).toEqual([winner, winner]);
  const review = run.events
    .filter((e) => e.type === "approval.requested")
    .find((e) => e.payload.stage.id === "review");
  expect(review?.payload.bindsTo).toEqual([{ name: "candidate", hash: winner }]);
});

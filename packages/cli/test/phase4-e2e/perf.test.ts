import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import type { BenchPlacement, Change } from "@agentrail/gates";
import {
  createBenchRunner,
  holdoutClaims,
  interleavedOrder,
  type PerfPlan,
} from "@agentrail/verifier";
import { buildEvaluators, buildEvidenceCard, evidenceRows } from "@agentrail/verify";
import {
  digestOf,
  memoryBlobStore,
  scriptedEffectors,
  scriptedObserver,
} from "@agentrail/workflow";
import { expect, it } from "vitest";
import { git, type Stack, start } from "./stack.ts";
import { install } from "./workspace.ts";

it("measures the approved yardstick, searches within the installed cap, and reviews fresh holdout pairs", async () => {
  const w = await install(),
    blobs = memoryBlobStore();
  const inputs = (name: string) => Array.from({ length: 50 }, (_, i) => digestOf([name, i]));
  const selection = inputs("public"),
    sealed = inputs("sealed");
  const yardstick = {
    version: 1,
    benchmark: "bench/test_solve.py::large",
    metric: "wall_time",
    units: "ns",
    warmup: 3,
    seed: 5,
    reps: { aa: 50, selection: 10, confirm: 50 },
    harnessHash: digestOf("bench launcher"),
    oracleHash: digestOf("oracle"),
    baselineHash: digestOf("a".repeat(40)),
    minimumEffect: { numerator: 3, denominator: 100 },
    guards: {
      peak_rss: { numerator: 10, denominator: 100 },
      suite_time: { numerator: 2, denominator: 100 },
    },
    publicDatasetHash: digestOf(selection),
    holdout: { version: "held-v1", datasetHash: digestOf(sealed) },
  };
  const workspace = {
    exec: async () => ({
      reason: "exit" as const,
      code: 0,
      stdout: "ok",
      stderr: "",
      durationMs: 1,
    }),
    readFile: async () => null,
    dispose: async () => {},
  };
  const bindings = new Map<string, Parameters<ReturnType<typeof createBenchRunner>["verify"]>[2]>(),
    runners = new Map<string, ReturnType<typeof createBenchRunner>>();
  const key = generateKeyPairSync("ed25519").privateKey;
  const placement: BenchPlacement = {
    async acquire(req, signal) {
      const bench = createBenchRunner({
        host: {
          pool: req.pool,
          hostId: "recorded-" + req.passId,
          cores: [0],
          claim: async () => ({ release: async () => {} }),
          observe: async () => ({
            os: "test",
            kernel: "test",
            hardware: "fixture",
            cpu: "fixture",
            cores: [0],
            governor: "performance",
            imageDigest: digestOf("image"),
            toolchainDigest: digestOf("tools"),
          }),
        },
        ttlMs: 60000,
        keyId: "fixture",
        signingKey: key,
        open: async (_change, lease) => ({
          workspace,
          inputs: bindings.get(lease.passId)!,
          measurement: async () => bindings.get(lease.passId),
        }),
      });
      runners.set(req.passId, bench);
      return bench.placement.acquire(req, signal);
    },
  };
  const changes = new Map<string, Change>();
  const claim = holdoutClaims(join(w.repo, "claims")),
    fresh: boolean[] = [],
    confirmed: string[] = [];
  const confirmCacheAccess: string[] = [];
  let stack: Stack;
  stack = await start({
    ...w,
    blobs,
    clock: { now: Date.UTC(2026, 11, 1) },
    domains: {},
    effectors: scriptedEffectors({}),
    output: (_req, a) => (a.name === "bench_spec" ? yardstick : undefined),
    engine: {
      describeChange: async () => ({ paths: ["src/solve.ts"], filesChanged: 1, linesChanged: 4 }),
    },
    changes: {
      stats: async () => undefined,
      read: async ({ git, hash }) => {
        const change: Change = {
          artifactHash: hash,
          repo: { slug: git.repo, url: "https://forge.invalid" },
          base: { ref: git.baseRef, sha: git.baseSha },
          head: { ref: git.ref, sha: git.headSha },
          files: [
            { path: "src/solve.ts", status: "modified", added: 3, removed: 1, binary: false },
          ],
          author: { kind: "bot", login: "agent" },
          labels: [],
        };
        changes.set(hash, change);
        return {
          ok: true,
          value: { change, reader: { patch: async () => "", readFile: async () => null } },
        };
      },
    },
    scheduler: {
      benchPlacement: placement,
      resolverInputs: async () => ({ codeowners: "* @reviewer" }),
      observer: scriptedObserver(),
    },
    pass: async (req) => {
      const lease = req.benchLease;
      if (!lease)
        return {
          evaluators: buildEvaluators({ github: git }),
          verifier: { provider: async () => workspace },
        };
      const run = (await stack.engine.view(req.runId))!;
      const reviewed = Object.values(run.approvals)
        .find((a) => a.policy === "yardstick" && a.status === "satisfied")
        ?.bindsTo.find((b) => b.name === "bench_spec");
      if (!reviewed) throw Error("No approved yardstick");
      const y = JSON.parse(
        new TextDecoder().decode((await blobs.get(reviewed.hash))!.content),
      ) as typeof yardstick;
      const mode =
          req.stage.id === "baseline" ? "aa" : req.stage.id === "confirm" ? "confirm" : "selection",
        reps = y.reps[mode];
      const plan: PerfPlan = {
        mode,
        passId: req.passId,
        artifactHash: req.change.hash,
        baselineHash: y.baselineHash,
        candidateHash: mode === "aa" ? y.baselineHash : digestOf(req.change.git.headSha),
        datasetHash: mode === "confirm" ? y.holdout.datasetHash : y.publicDatasetHash,
        inputs: (mode === "confirm" ? sealed : selection).slice(0, reps),
        reps,
        seed: y.seed,
        minimumEffect: y.minimumEffect,
        guards: y.guards,
        ...(mode === "confirm" && {
          holdout: {
            version: y.holdout.version,
            selectionInputs: selection,
            selectionDatasetHash: y.publicDatasetHash,
          },
        }),
      };
      const binding = {
        harnessHash: y.harnessHash,
        oracleHash: y.oracleHash,
        inputHash: plan.datasetHash,
        baselineHash: plan.baselineHash,
        candidateHash: plan.candidateHash,
        seed: y.seed,
        measurementOrder: interleavedOrder(y.seed, reps),
      };
      bindings.set(req.passId, binding);
      const bench = runners.get(req.passId)!;
      return {
        ...(mode === "confirm" && {
          cache: {
            get: async () => {
              confirmCacheAccess.push("read");
              return undefined;
            },
            set: async () => {
              confirmCacheAccess.push("write");
            },
          },
        }),
        evaluators: buildEvaluators({
          github: git,
          domains: {
            perf: {
              plan,
              provider: {
                claim,
                verify: async (proof) => bench.verify(proof, lease, binding),
                measure: async () => {
                  if (mode === "confirm") confirmed.push(plan.artifactHash);
                  return plan.inputs.map((inputHash, rep) => ({
                    rep,
                    inputHash,
                    passId: plan.passId,
                    baseOutput: digestOf(inputHash),
                    headOutput: digestOf(inputHash),
                    ticks: { base: 100, head: mode === "aa" ? 100 : 75 },
                    guards: {
                      peak_rss: { base: 100, head: 102 },
                      suite_time: { base: 100, head: 101 },
                    },
                  }));
                },
              },
            },
          },
        }),
        verifier: {
          provider: async (change, opts) => {
            if (mode === "confirm") fresh.push(opts.fresh === true);
            const host = await bench.provider(change, opts);
            await host.exec("head", { argv: ["recorded-measurement"] });
            return host;
          },
        },
      };
    },
  });
  try {
    const id = await stack.submit("perf.optimize");
    await stack.scheduler.drain();
    const approval = await stack.approve(id, "reviewer");
    expect(approval.bindsTo).toContainEqual({ name: "bench_spec", hash: digestOf(yardstick) });
    await stack.scheduler.drain();
    const run = (await stack.engine.view(id))!,
      all = (await stack.history()).filter((e) => e.stream === "run:" + id);
    const review = Object.values(run.approvals).find((a) => a.policy === "one");
    if (!review)
      throw Error(
        JSON.stringify({ current: run.current, latest: all.slice(-4).map((e) => e.payload) }),
      );
    const hash = review.bindsTo[0]!.hash;
    expect(confirmed).toEqual([hash]);
    expect(fresh).toEqual([true]);
    expect(confirmCacheAccess).toEqual([]);
    expect(
      all
        .filter((e) => e.type === "gate.result_recorded")
        .some((e) => e.payload.gate === "aa_noise" && e.payload.result === "pass"),
    ).toBe(true);

    expect(await claim(yardstick.holdout.version, yardstick.holdout.datasetHash)).toBe(false);
    const loop = all.find((e) => e.type === "loop.completed")!;
    expect(loop.payload.iterations).toBeLessThanOrEqual(6);
    const fanouts = all.filter((e) => e.type === "fanout.started");
    expect(fanouts.length).toBeGreaterThan(0);
    expect(fanouts).toHaveLength(loop.payload.iterations);
    expect(fanouts.every((e) => e.payload.branches.length === 6)).toBe(true);
    expect(loop.payload.best?.hash).toBe(hash);
    const pass = Object.values(run.passes).find((p) => p.stage.id === "confirm")!;
    const published = Object.values(run.effects).find(
      (e) => e.effect === "github.open_pull_request" && e.artifactHash === hash,
    )?.result;
    if (typeof published?.number !== "number" || typeof published.url !== "string")
      throw Error("Missing recorded PR receipt");
    const confirmedAt = all
      .filter((e) => e.type === "gate.pass_completed")
      .find((e) => e.payload.passId === pass.passId);
    if (!confirmedAt) throw Error("Missing completed confirmation pass");
    const built = await buildEvidenceCard({
      runId: id,
      workItem: {
        id: run.workItem.id,
        title: run.workItem.title,
        sourceType: run.workItem.source.type,
        externalId: id,
        url: "https://forge.invalid/issue",
      },
      workflow: { name: run.template.name, version: run.template.version },
      change: {
        ...changes.get(hash)!,
        pullRequest: {
          number: published.number,
          url: published.url,
          title: "Measured change",
          body: "",
          draft: true,
        },
      },
      rows: evidenceRows(all, hash, pass.passId),
      verifiedAt: confirmedAt.occurredAt,
      version: 1,
    });
    if (!built.ok) throw Error(built.error);
    const guards = built.card.gates.find((g) => g.name === "guard_metrics")!;
    const data = JSON.parse(
      new TextDecoder().decode((await blobs.get(guards.evidence![0]!.hash))!.content),
    );
    expect(data.plan.holdout.version).toBe(yardstick.holdout.version);
    expect(data.pairs).toHaveLength(50);
    expect(data.pairs.map((p: { inputHash: string }) => p.inputHash)).toEqual(sealed);
    expect(data.pairs[0]).toMatchObject({
      ticks: { base: 100, head: 75 },
      guards: { peak_rss: { base: 100, head: 102 }, suite_time: { base: 100, head: 101 } },
    });
    await stack.approve(id, "reviewer");
    await stack.scheduler.drain();
    expect((await stack.engine.view(id))?.status).toBe("succeeded");
  } finally {
    await stack.close();
    await w.close();
  }
}, 60000);

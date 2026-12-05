import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SignedBenchProof } from "@agentrail/contracts";
import { expect, it, vi } from "vitest";
import {
  comparePerf,
  createPerfEvaluator,
  differentialOracle,
  holdoutClaims,
  interleavedOrder,
  type PerfPair,
  type PerfPlan,
  pairedBootstrap,
  splitMix64,
} from "../src/perf/index.ts";
import { fakeChange, gateContext } from "./harness.ts";

const hash = (c: string) => `sha256:${c.repeat(64)}`;
const input = hash("1");
const spec: PerfPlan = {
  mode: "confirm",
  passId: "p1",
  artifactHash: fakeChange.artifactHash,
  baselineHash: hash("b"),
  candidateHash: hash("c"),
  datasetHash: hash("d"),
  inputs: Array(6).fill(input),
  reps: 6,
  seed: 5,
  minimumEffect: { numerator: 3, denominator: 100 },
  guards: { rss: { numerator: 1, denominator: 10 } },
  holdout: { version: "sealed-v1", selectionDatasetHash: hash("9"), selectionInputs: [hash("0")] },
};
const pairs: PerfPair[] = [
  [105, 100],
  [111, 103],
  [150, 113],
  [125, 104],
  [111, 90],
  [145, 123],
].map(([base = 0, head = 0], rep) => ({
  rep,
  passId: spec.passId,
  inputHash: input,
  baseOutput: hash("a"),
  headOutput: hash("a"),
  ticks: { base, head },
  guards: { rss: { base: 10, head: 11 } },
}));

it("replays the SplitMix64 v1 sequence", () => {
  const next = splitMix64(0);
  expect(Array.from({ length: 5 }, () => next().toString(16))).toEqual([
    "e220a8397b1dcdaf",
    "6e789e6aa1b965f4",
    "6c45d188009454f",
    "f88bb8a8724c81ec",
    "1b39896a51a8749b",
  ]);
});

it("pins percentile ranks and honors the exact inclusive lower bound", () => {
  expect(
    pairedBootstrap(
      pairs.map((p) => p.ticks),
      6,
      5,
    ),
  ).toEqual({
    lower: { numerator: 702n, denominator: 633n },
    upper: { numerator: 783n, denominator: 622n },
  });
  expect(
    comparePerf({ ...spec, minimumEffect: { numerator: 69, denominator: 633 } }, pairs).result,
  ).toBe("pass");
  expect(
    comparePerf({ ...spec, minimumEffect: { numerator: 70, denominator: 633 } }, pairs).result,
  ).toBe("fail");
});

it("rejects wrong or missing outputs and incomplete or duplicated repetitions", () => {
  for (const observations of [
    pairs.slice(1),
    pairs.map((p) => ({ ...p, rep: 0 })),
    pairs.map((p) => ({ ...p, headOutput: hash("b") })),
    pairs.map((p) => ({ ...p, headOutput: "", baseOutput: "" })),
  ]) {
    expect(differentialOracle(spec, observations).result).toBe("fail");
  }
});

it("A/A blocks equality at the half-width limit and missing repetitions", () => {
  const aa: PerfPlan = {
    ...spec,
    mode: "aa",
    candidateHash: spec.baselineHash,
    minimumEffect: { numerator: 1, denominator: 2 },
  };
  const noise = pairs.map((p) => ({
    ...p,
    ticks: { base: p.rep % 2 === 0 ? 100 : 175, head: 100 },
  }));
  expect(comparePerf(aa, noise).result).toBe("fail");
  expect(
    comparePerf({ ...aa, minimumEffect: { numerator: 51, denominator: 100 } }, noise).result,
  ).toBe("pass");
  expect(comparePerf(aa, noise.slice(1)).result).toBe("fail");
});

it("guard tolerance is inclusive and each approved metric is required", () => {
  expect(comparePerf(spec, pairs).result).toBe("pass");
  for (const guards of [{}, { rss: { base: 10, head: 12 } }]) {
    expect(
      comparePerf(
        spec,
        pairs.map((p) => ({ ...p, guards }) as PerfPair),
      ).result,
    ).toBe("fail");
  }
});

const environment = {
  hardware: "fixture",
  cpu: "fixture",
  cores: [0],
  governor: "performance",
  os: "fixture",
  kernel: "fixture",
  imageDigest: hash("a"),
  toolchainDigest: hash("a"),
};
const proof: SignedBenchProof = {
  manifest: {
    version: 1,
    environment,
    environmentFingerprint: hash("e"),
    passId: spec.passId,
    leaseId: "fake-lease",
    expiresAt: "2026-12-05T12:00:00Z",
    harnessHash: hash("a"),
    oracleHash: hash("a"),
    inputHash: spec.datasetHash,
    seed: spec.seed,
    measurementOrder: interleavedOrder(spec.seed, spec.reps),
    baselineHash: spec.baselineHash,
    candidateHash: spec.candidateHash,
  },
  algorithm: "Ed25519",
  keyId: "fixture",
  signature: "fixture",
};
const context = (
  kind:
    | "builtin.bench_compare"
    | "builtin.differential_test"
    | "builtin.guard_metrics" = "builtin.bench_compare",
  benchProof = proof,
) =>
  gateContext(
    { kind, enforcement: "hard_mandatory" },
    {
      fresh: true,
      workspace: {
        benchProof,
        exec: async () => {
          throw new Error("unused");
        },
        readFile: async () => null,
        dispose: async () => {},
      },
    },
  );
it("claims once before measuring, across concurrent workers, retries and sibling gates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-perf-"));
  try {
    const measure = vi.fn(async () => pairs);
    const worker = () =>
      createPerfEvaluator(spec, { verify: async () => true, measure, claim: holdoutClaims(dir) });
    const a = worker();
    const [oracle, bench, other] = await Promise.all([
      a.evaluate(context("builtin.differential_test")),
      a.evaluate(context()),
      worker().evaluate(context()),
    ]);
    expect(oracle.result).toBe(bench.result);
    expect([bench.result, other.result].sort()).toEqual(["fail", "pass"]);
    expect((await worker().evaluate(context())).result).toBe("fail");
    expect(measure).toHaveBeenCalledTimes(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("blocks overlapping datasets, stale attestations, and reused selection samples", async () => {
  const measure = vi.fn(async () => pairs.map((p) => ({ ...p, passId: "selection-pass" })));
  const provider = { measure, claim: async () => true, verify: async () => true };
  const overlap = {
    ...spec,
    holdout: { version: "sealed-v1", selectionDatasetHash: hash("9"), selectionInputs: [input] },
  };
  expect((await createPerfEvaluator(overlap, provider).evaluate(context())).result).toBe("fail");
  expect(
    (
      await createPerfEvaluator(spec, { ...provider, verify: async () => false }).evaluate(
        context(),
      )
    ).result,
  ).toBe("fail");
  expect(measure).toHaveBeenCalledTimes(0);
  expect((await createPerfEvaluator(spec, provider).evaluate(context())).result).toBe("fail");
  expect(measure).toHaveBeenCalledTimes(1);
});

it("retains exact target decisions when two ratios round to the same Number", () => {
  const large = Number.MAX_SAFE_INTEGER;
  const observations = pairs.map((p) => ({ ...p, ticks: { base: large, head: large - 1 } }));
  expect(
    comparePerf({ ...spec, minimumEffect: { numerator: 1, denominator: large - 1 } }, observations)
      .result,
  ).toBe("pass");
  expect(
    comparePerf({ ...spec, minimumEffect: { numerator: 1, denominator: large - 2 } }, observations)
      .result,
  ).toBe("fail");
});

it("rechecks the proof after measuring and spends the attempt even on failure", async () => {
  let verified = true;
  const claim = vi.fn(async () => true);
  const evaluator = createPerfEvaluator(spec, {
    verify: async () => verified,
    claim,
    measure: async () => {
      verified = false;
      return pairs;
    },
  });
  expect((await evaluator.evaluate(context())).result).toBe("fail");
  expect(claim).toHaveBeenCalledTimes(1);
});

it("rejects a confirmation with no guard metrics", () => {
  expect(comparePerf({ ...spec, guards: {} }, pairs).result).toBe("fail");
});

it("spends both the dataset and version across claims", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-perf-"));
  try {
    const claim = holdoutClaims(dir);
    expect(await claim("one", hash("a"))).toBe(true);
    expect(await claim("one", hash("b"))).toBe(false);
    expect(await claim("renamed", hash("a"))).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

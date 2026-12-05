import type { SignedBenchProof } from "@agentrail/contracts";
import {
  type CacheAwareEvaluator,
  canonicalJson,
  digestOfSync,
  type GateContext,
  type GateOutcome,
} from "@agentrail/gates";
import { compareRatio, interleavedOrder, pairedBootstrap, type Ticks } from "./statistics.ts";

type Allowance = { numerator: number; denominator: number };
/** Values are pinned by the approved spec, independently of runner output. Input hashes
 * enumerate the expected timed corpus / seeded fuzz cases in repetition order. */
export type PerfPlan = {
  mode: "aa" | "selection" | "confirm";
  passId: string;
  artifactHash: string;
  baselineHash: string;
  candidateHash: string;
  datasetHash: string;
  inputs: readonly string[];
  reps: number;
  seed: number;
  minimumEffect: Allowance;
  /** Each named guard is a lower-is-better quantity measured on every pair. */
  guards: Readonly<Record<string, Allowance>>;
  holdout?: { version: string; selectionInputs: readonly string[]; selectionDatasetHash: string };
};
export type PerfPair = {
  rep: number;
  passId: string;
  inputHash: string;
  baseOutput: string;
  headOutput: string;
  ticks: Ticks;
  guards: Readonly<Record<string, Ticks>>;
};

export interface PerfProvider {
  /** Verify signature, pinned environment, current exclusive lease and approved harness/oracle. */
  verify(proof: SignedBenchProof, ctx: GateContext): Promise<boolean>;
  /** Globally atomic across runs and retries. Must survive worker restarts. */
  claim(version: string, datasetHash: string): Promise<boolean>;
  /** Trusted runner, called after charging a confirmation. Returns paired observations from
   * this pass in manifest order, with canonical output digests from the pinned oracle. */
  measure(proof: SignedBenchProof, signal: AbortSignal): Promise<readonly PerfPair[]>;
}

const fail = (summary: string): GateOutcome => ({ result: "fail", summary });
const pass = (summary: string): GateOutcome => ({ result: "pass", summary });
const digest = (value: string) => /^sha256:[0-9a-f]{64}$/.test(value);
const allowance = (a: Allowance) =>
  a &&
  Number.isSafeInteger(a.numerator) &&
  a.numerator >= 0 &&
  Number.isSafeInteger(a.denominator) &&
  a.denominator > 0;

function isolated(plan: PerfPlan) {
  const seal = plan.holdout;
  if (
    !seal?.version.trim() ||
    !digest(seal.selectionDatasetHash) ||
    seal.selectionDatasetHash === plan.datasetHash ||
    seal.selectionInputs.length === 0
  )
    return false;
  const used = new Set(seal.selectionInputs);
  return seal.selectionInputs.every(digest) && plan.inputs.every((input) => !used.has(input));
}

export function differentialOracle(plan: PerfPlan, pairs: readonly PerfPair[]): GateOutcome {
  if (
    !Number.isSafeInteger(plan.reps) ||
    plan.reps < 2 ||
    pairs.length !== plan.reps ||
    plan.inputs.length !== plan.reps
  )
    return fail("Missing benchmark repetitions");
  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i];
    if (
      !p ||
      p.rep !== i ||
      p.passId !== plan.passId ||
      !digest(p.inputHash) ||
      p.inputHash !== plan.inputs[i]
    )
      return fail("Unexpected benchmark repetition, pass or input");
    if (!digest(p.baseOutput) || p.baseOutput !== p.headOutput)
      return fail("Differential oracle mismatch");
  }
  return pass("Paired outputs match on every approved input");
}

function checkGuards(plan: PerfPlan, pairs: readonly PerfPair[]): GateOutcome {
  if (!Object.keys(plan.guards).length) return fail("Missing benchmark guards");
  for (const [name, max] of Object.entries(plan.guards)) {
    if (!allowance(max)) return fail("Invalid guard tolerance");
    let base = 0n;
    let head = 0n;
    for (const pair of pairs) {
      const v = pair.guards[name];
      if (
        !v ||
        !Number.isSafeInteger(v.base) ||
        v.base < 0 ||
        !Number.isSafeInteger(v.head) ||
        v.head < 0
      )
        return fail(`Missing or invalid guard: ${name}`);
      base += BigInt(v.base);
      head += BigInt(v.head);
    }
    if ((head - base) * BigInt(max.denominator) > base * BigInt(max.numerator))
      return fail(`Guard regressed: ${name}`);
  }
  return pass("All guards meet their tolerances");
}

/** Replay on already authenticated raw pairs. Never opens or consumes the holdout. */
export function comparePerf(plan: PerfPlan, pairs: readonly PerfPair[]): GateOutcome {
  if (plan.mode === "confirm" && !isolated(plan))
    return fail("Holdout is not isolated from selection");
  const oracle = differentialOracle(plan, pairs);
  if (oracle.result !== "pass") return oracle;
  const ci = pairedBootstrap(
    pairs.map((p) => p.ticks),
    plan.reps,
    plan.seed,
  );
  if (!ci || !allowance(plan.minimumEffect)) return fail("Invalid timing samples or target");
  const effect = {
    numerator: BigInt(plan.minimumEffect.numerator),
    denominator: BigInt(plan.minimumEffect.denominator),
  };
  const { lower, upper } = ci;
  const detail = `ci95=[${lower.numerator}/${lower.denominator},${upper.numerator}/${upper.denominator}]`;
  if (plan.mode === "aa") {
    if (plan.baselineHash !== plan.candidateHash) return fail("A/A requires identical revisions");
    // A/A half-width < half the minimum effect is equivalent to full width < effect.
    const width = {
      numerator: upper.numerator * lower.denominator - lower.numerator * upper.denominator,
      denominator: upper.denominator * lower.denominator,
    };
    const narrow = compareRatio(width, effect) < 0;
    return { ...(narrow ? pass("Stable A/A") : fail("Noisy A/A")), detail };
  }
  const target = {
    numerator: effect.denominator + effect.numerator,
    denominator: effect.denominator,
  };
  if (compareRatio(lower, target) < 0) return { ...fail("Speedup below target"), detail };
  const guards = checkGuards(plan, pairs);
  const total = pairs.reduce(
    (s, p) => ({ base: s.base + BigInt(p.ticks.base), head: s.head + BigInt(p.ticks.head) }),
    { base: 0n, head: 0n },
  );
  return { ...guards, detail, metrics: { speedup: Number(total.base) / Number(total.head) } };
}

/** Construct for one approved pass. Parallel gates share its single trusted measurement.
 * A new pass or reconstructed worker must claim the sealed version again. */
export function createPerfEvaluator(plan: PerfPlan, provider: PerfProvider): CacheAwareEvaluator {
  let batchProof: string | undefined;
  let measured: ReturnType<typeof measure> | undefined;
  const measure = async (proof: SignedBenchProof, ctx: GateContext) => {
    if (
      plan.mode === "confirm" &&
      (!plan.holdout || !(await provider.claim(plan.holdout.version, plan.datasetHash)))
    )
      return null;
    ctx.signal.throwIfAborted();
    const pairs = await provider.measure(proof, ctx.signal);
    const evidence = await ctx.evidence.put({
      kind: "metrics",
      label: "Paired benchmark measurements",
      mediaType: "application/json",
      content: canonicalJson({ version: 1, plan, proof, pairs }),
    });
    return { pairs, evidence };
  };
  return {
    kinds: ["builtin.differential_test", "builtin.bench_compare", "builtin.guard_metrics"],
    tier: "execution",
    cache: "never",
    async evaluate(ctx) {
      const proof = ctx.workspace?.benchProof;
      const spec = ctx.gate.spec;
      if (
        ctx.change.artifactHash !== plan.artifactHash ||
        !proof ||
        !(await provider.verify(proof, ctx))
      )
        return fail("Missing or invalid benchmark attestation");
      const m = proof.manifest;
      if (
        m.passId !== plan.passId ||
        m.inputHash !== plan.datasetHash ||
        m.seed !== plan.seed ||
        m.baselineHash !== plan.baselineHash ||
        m.candidateHash !== plan.candidateHash ||
        !Number.isSafeInteger(plan.reps) ||
        plan.reps < 2 ||
        plan.reps !== plan.inputs.length ||
        m.measurementOrder.length !== 2 * plan.reps
      )
        return fail("Benchmark manifest differs from approved pass");
      if (plan.mode === "confirm" && !isolated(plan))
        return fail("Holdout is not isolated from selection");
      if (spec.kind === "builtin.bench_compare") {
        const aa = "compare" in spec && spec.compare === "baseline_vs_baseline";
        if (
          aa !== (plan.mode === "aa") ||
          ("reps" in spec && spec.reps !== plan.reps) ||
          ("inputs" in spec && (spec.inputs === "holdout") !== (plan.mode === "confirm")) ||
          (plan.mode === "confirm" && !ctx.fresh)
        )
          return fail("Comparison differs from approved measurement mode");
        if (
          "pass_when" in spec &&
          spec.pass_when !==
            (aa
              ? "ci95.half_width < params.min_effect / 2.0"
              : "ci95.lower >= 1.0 + params.min_effect")
        )
          return fail("Unsupported benchmark threshold expression");
      }
      if (
        spec.kind === "builtin.differential_test" &&
        "with" in spec &&
        spec.with?.inputs === "holdout" &&
        plan.mode !== "confirm"
      )
        return fail("Holdout oracle requires a confirmation pass");
      if (plan.mode === "confirm" || ("order" in spec && spec.order === "random_interleaved")) {
        const order = interleavedOrder(plan.seed, plan.reps);
        if (!order.every((arm, i) => arm === m.measurementOrder[i]))
          return fail("Incorrect seeded measurement order");
      }
      const proofDigest = digestOfSync(proof);
      if (batchProof !== undefined && batchProof !== proofDigest)
        return fail("Benchmark proof changed during the pass");
      batchProof = proofDigest;
      measured ??= measure(proof, ctx);
      const batch = await measured;
      if (!batch) return fail("Holdout version already consumed");
      if (!(await provider.verify(proof, ctx)))
        return fail("Benchmark attestation expired during measurement");
      const { pairs, evidence } = batch;
      let outcome =
        spec.kind === "builtin.bench_compare"
          ? comparePerf(plan, pairs)
          : differentialOracle(plan, pairs);
      if (spec.kind === "builtin.guard_metrics" && outcome.result === "pass")
        outcome = checkGuards(plan, pairs);
      return { ...outcome, evidence: [evidence] };
    },
  };
}

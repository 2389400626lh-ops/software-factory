export const EVALS_PACKAGE = "@agentrail/evals" as const;
export { requestDigest as manifestDigest } from "@agentrail/core";
export {
  appendCaseToBenchmarkSuite,
  type BenchmarkExecuteInput,
  type BenchmarkExecutionMode,
  type BenchmarkExecutor,
  type BenchmarkObservation,
  type BenchmarkReport,
  computeParetoFrontier,
  type ExternalBenchmarkEvaluator,
  recommendBenchmarkVariants,
  runBenchmarkSuite,
} from "./benchmark.ts";
export {
  type CassetteStore,
  cassetteKey,
  loadCassettes,
  type ReplayCall,
  type ReplayRequest,
  type Variant,
} from "./cassette.ts";
export {
  type CaseManifest,
  type Classification,
  checkLeakage,
  loadCaseManifest,
  type Outcome,
  type ReplayCase,
  type ReplaySource,
} from "./manifest.ts";
export * from "./meta/index.ts";
export { type ReplayPlan, runReplay } from "./replay.ts";

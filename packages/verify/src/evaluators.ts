/**
 * Every gate kind a verification can run, and the verifier sandbox for the execution tier.
 *
 * | Tier | Kinds | From |
 * |---|---|---|
 * | static | protected_paths, diff_limits, dedupe, changed_files_match_intent, policy | @agentrail/gates |
 * | execution | command, fail_to_pass, secret_scan | @agentrail/verifier |
 * | external | required_checks, external_check | @agentrail/github |
 * | judge | llm_judge | @agentrail/judge, only with a model catalog and model-proxy access |
 *
 * Without a judge model, an `llm_judge` gate still has an evaluator: it returns `error` with the
 * reason, so an advisory judge is recorded as an error and doesn't block, while a soft_mandatory
 * one fails closed. It sits in the judge tier, so it runs last like a real judge.
 */
import type { RunnerSpec } from "@agentrail/contracts";
import {
  createStaticBuiltins,
  type DedupeLookup,
  type EvidenceSink,
  type GateEvaluator,
  type VerifierProvider,
} from "@agentrail/gates";
import { type GitHubClient, githubGateEvaluator } from "@agentrail/github";
import {
  type CalibrationSink,
  type CatalogEntry,
  createJudgeEvaluator,
  type JudgeModel,
  type PassWhenEvaluator,
} from "@agentrail/judge";
import { createDockerProvider } from "@agentrail/sandbox/docker";
import {
  createCommandEvaluator,
  createFailToPassEvaluator,
  createVerifierProvider,
  DEFAULT_VERIFIER_IMAGE,
  secretScanEvaluator,
} from "@agentrail/verifier";
import type { GitAuth } from "./git-tree.ts";

export type JudgeAccess = {
  /** Reaches models through @agentrail/model-proxy (`createProxyJudgeModel`) or a fake. */
  model: JudgeModel;
  catalog: readonly CatalogEntry[];
  calibration?: CalibrationSink;
  passWhen?: PassWhenEvaluator;
};

export type VerifierSettings = {
  /** "docker" (default) or "local", which runs gate commands on this machine without isolation. */
  isolation?: "docker" | "local";
  /** Authorization for the host-side Git fetch of base and head. Never enters the sandbox. */
  gitAuth?: GitAuth;
  /** Docker container names start with this (default "agentrail-verifier"). */
  containerPrefix?: string;
  /** A verified gitleaks executable, needed by secret_scan with local isolation. */
  gitleaksPath?: string;
  /** Replaces the verifier sandbox entirely (tests, other adapters). */
  provider?: VerifierProvider;
};

export const UNCONFIGURED_JUDGE: GateEvaluator = {
  kinds: ["llm_judge"],
  tier: "judge",
  async evaluate() {
    return {
      result: "error",
      summary: "No judge model is configured (a model catalog and model-proxy access)",
    };
  },
};

/** Never another run for the same work item: one PR is one work item and one verify run. */
export const ONE_RUN_PER_PULL_REQUEST: DedupeLookup = async () => [];

export function buildEvaluators(input: {
  github: GitHubClient;
  githubPollMs?: number;
  dedupe?: DedupeLookup;
  judge?: JudgeAccess;
}): GateEvaluator[] {
  return [
    ...createStaticBuiltins({ dedupe: input.dedupe ?? ONE_RUN_PER_PULL_REQUEST }),
    createCommandEvaluator(),
    createFailToPassEvaluator(),
    secretScanEvaluator,
    githubGateEvaluator(input.github, input.githubPollMs),
    input.judge
      ? createJudgeEvaluator({
          model: input.judge.model,
          catalog: input.judge.catalog,
          ...(input.judge.calibration ? { calibration: input.judge.calibration } : {}),
          ...(input.judge.passWhen ? { passWhen: input.judge.passWhen } : {}),
        })
      : UNCONFIGURED_JUDGE,
  ];
}

/**
 * The verifier provider for one verification. `runner` is the plan's runner, used when a gate
 * names none; `runners` are the base revision's `.factory/runners`.
 */
export function buildVerifier(input: {
  settings: VerifierSettings;
  evidence: EvidenceSink;
  runner: string | undefined;
  runners: Readonly<Record<string, RunnerSpec>>;
}): VerifierProvider {
  const { settings } = input;
  if (settings.provider) return settings.provider;
  const isolation = settings.isolation ?? "docker";
  return createVerifierProvider({
    evidence: input.evidence,
    isolation,
    resolveRunner(name) {
      const chosen = name ?? input.runner;
      if (chosen === undefined) return {};
      const spec = input.runners[chosen];
      if (!spec) throw new Error(`runner ${chosen} is not in .factory/runners`);
      return spec;
    },
    ...(settings.gitAuth ? { gitAuth: settings.gitAuth } : {}),
    ...(settings.gitleaksPath ? { gitleaksPath: settings.gitleaksPath } : {}),
    // One name for every container the verifier starts (sandboxes and the gitleaks helper).
    namePrefix: settings.containerPrefix ?? "agentrail-verifier",
    ...(isolation === "docker"
      ? {
          sandboxProvider: createDockerProvider({
            image: DEFAULT_VERIFIER_IMAGE,
            containerNamePrefix: settings.containerPrefix ?? "agentrail-verifier",
          }),
        }
      : {}),
  });
}

/**
 * Benchmark Suites & Pareto Frontier HTTP routes (ADR-0028).
 *
 * Serves `.factory/benchmarks/*.yaml` suites, executes multi-variant benchmark runs through
 * `@agentrail/evals` (with optional external evaluators such as AgentRail Evaluations), and lets
 * operators append real runs as pinned benchmark cases directly from Run Detail.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  type AddBenchmarkCaseRequest,
  API_ROUTES,
  type BenchmarkDetailResponse,
  type BenchmarkListResponse,
  type BenchmarkReportView,
  type BenchmarkSuite,
  type BenchmarkSuiteSummaryView,
  validate,
} from "@agentrail/contracts";
import {
  appendCaseToBenchmarkSuite,
  type BenchmarkExecutor,
  type ExternalBenchmarkEvaluator,
  runBenchmarkSuite,
} from "@agentrail/evals";
import type { Context, Hono } from "hono";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { error as errorFn, jsonBody as jsonBodyFn } from "./app.ts";
import { isRecord } from "./requests.ts";
import { denied, type ServerEnv } from "./team.ts";

export interface BenchmarkRoutesOptions {
  /** Absolute path to repository root or `.factory/` dir holding `benchmarks/*.yaml`. */
  factoryDir?: string;
  /** Optional in-memory seed suites (useful for hosted demo workspaces or tests). */
  suites?: BenchmarkSuite[];
  /** Optional precomputed reports keyed by suite name. */
  initialReports?: Record<string, BenchmarkReportView>;
  /** Executor that runs each (variant, case, repetition). Defaults to a deterministic replay stub if omitted. */
  execute?: BenchmarkExecutor;
  /** Optional external evaluators (e.g. AgentRail Evaluations). */
  evaluators?: readonly ExternalBenchmarkEvaluator[];
  /** Clock override for deterministic tests. */
  now?: () => string;
}

const SUITE_NAME = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/;

function resolveBenchmarksDir(factoryDir: string | undefined): string | undefined {
  if (!factoryDir) return undefined;
  const abs = resolve(factoryDir);
  const root =
    abs.endsWith(`${sep}.factory`) || existsSync(join(abs, "factory.yaml"))
      ? abs
      : existsSync(join(abs, ".factory"))
        ? join(abs, ".factory")
        : abs;
  return join(root, "benchmarks");
}

function deterministicFallbackExecute(): BenchmarkExecutor {
  return ({ variant, benchCase, repetition }) => {
    const seed = `${variant.id}:${benchCase.id}:${repetition}`;
    let hash = 0;
    for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
    const isRouter = Boolean(variant.router);
    const isMini =
      (variant.model ?? "").includes("mini") || (variant.model ?? "").includes("haiku");
    const isOpus = (variant.model ?? "").includes("opus") || (variant.model ?? "").includes("pro");
    const passProb = isRouter ? 0.92 : isOpus ? 0.95 : isMini ? 0.62 : 0.82;
    const gateResults: Record<string, "pass" | "fail"> = {};
    let idx = 0;
    for (const [gate, expected] of Object.entries(benchCase.expected_gates)) {
      const roll = ((hash + idx * 97) % 100) / 100;
      gateResults[gate] = roll < passProb ? expected : expected === "pass" ? "fail" : "pass";
      idx++;
    }
    const baseCost = isMini ? 0.35 : isRouter ? 1.15 : isOpus ? 4.2 : 2.1;
    const baseLatency = isMini ? 9_000 : isRouter ? 15_000 : isOpus ? 34_000 : 21_000;
    return {
      gateResults,
      costUsd: Math.round((baseCost + (hash % 25) * 0.01) * 1000) / 1000,
      latencyMs: baseLatency + (hash % 4_000),
      humanReviewMs: 90_000 + (hash % 30_000),
    };
  };
}

function mayMutateBenchmarks(c: Context<ServerEnv>, replica: boolean): Response | undefined {
  if (replica) return denied(c, "read_only_replica");
  const who = c.get("caller");
  if (!who) return undefined;
  if (
    !who.view.can(who.actor, "team_policy.manage") &&
    !who.view.can(who.actor, "work_items.create")
  ) {
    return denied(c, "role_required", "work_items.create");
  }
  return undefined;
}

export function benchmarkRoutes(
  app: Hono<ServerEnv>,
  opts: BenchmarkRoutesOptions | undefined,
  helpers: {
    error: typeof errorFn;
    jsonBody: typeof jsonBodyFn;
    replica: boolean;
  },
) {
  if (!opts) return;
  const { error, jsonBody, replica } = helpers;
  const benchDir = resolveBenchmarksDir(opts.factoryDir);
  const reports = new Map<string, BenchmarkReportView>(Object.entries(opts.initialReports ?? {}));
  const memorySuites = new Map<string, BenchmarkSuite>(
    (opts.suites ?? []).map((s) => [s.metadata.name, s]),
  );

  function loadSuites(): Map<string, { suite: BenchmarkSuite; filePath?: string }> {
    const out = new Map<string, { suite: BenchmarkSuite; filePath?: string }>();
    for (const [name, suite] of memorySuites.entries()) out.set(name, { suite });
    if (benchDir && existsSync(benchDir) && statSync(benchDir).isDirectory()) {
      for (const file of readdirSync(benchDir).sort()) {
        if (!/\.ya?ml$/i.test(file)) continue;
        const abs = join(benchDir, file);
        if (!statSync(abs).isFile()) continue;
        try {
          const parsed = parseYaml(readFileSync(abs, "utf8"));
          const checked = validate("BenchmarkSuite", parsed);
          if (checked.ok) {
            out.set(checked.value.metadata.name, { suite: checked.value, filePath: abs });
          }
        } catch {
          // Ignore malformed files; Config Studio surfaces diagnostics.
        }
      }
    }
    return out;
  }

  function toDetail(suite: BenchmarkSuite): BenchmarkDetailResponse {
    return {
      name: suite.metadata.name,
      ...(suite.metadata.description ? { description: suite.metadata.description } : {}),
      workflow: suite.spec.workflow,
      repetitions: suite.spec.repetitions ?? 1,
      cases: (suite.spec.cases ?? []).map((c) => ({
        id: c.id,
        title: c.title,
        ...(c.source_run_id ? { sourceRunId: c.source_run_id } : {}),
        split: c.split ?? "test",
        ...(c.risk_tier ? { riskTier: c.risk_tier } : {}),
        expectedGates: c.expected_gates,
      })),
      variants: suite.spec.variants.map((v) => ({
        id: v.id,
        label: v.label ?? v.id,
        baseline: v.baseline === true,
        ...(v.harness ? { harness: v.harness } : {}),
        ...(v.model ? { model: v.model } : {}),
        ...(v.router ? { router: v.router } : {}),
        ...(v.agent ? { agent: v.agent } : {}),
        ...(v.profile ? { profile: v.profile } : {}),
      })),
      report: reports.get(suite.metadata.name) ?? null,
    };
  }

  app.get(API_ROUTES.benchmarks, (c) => {
    const all = loadSuites();
    const suites: BenchmarkSuiteSummaryView[] = [...all.values()]
      .sort((a, b) => a.suite.metadata.name.localeCompare(b.suite.metadata.name))
      .map(({ suite }) => {
        const latest = reports.get(suite.metadata.name);
        return {
          name: suite.metadata.name,
          ...(suite.metadata.description ? { description: suite.metadata.description } : {}),
          workflow: suite.spec.workflow,
          variantCount: suite.spec.variants.length,
          caseCount: suite.spec.cases?.length ?? 0,
          repetitions: suite.spec.repetitions ?? 1,
          ...(latest
            ? {
                latestReport: {
                  generatedAt: latest.generatedAt,
                  reportDigest: latest.reportDigest,
                  recommendations: latest.recommendations,
                  frontiers: latest.frontiers,
                },
              }
            : {}),
        };
      });
    const response: BenchmarkListResponse = { suites };
    return c.json(response);
  });

  app.get(API_ROUTES.benchmarkSuite, (c) => {
    const name = c.req.param("suite");
    if (!SUITE_NAME.test(name)) return error(c, 400, "invalid benchmark suite name");
    const entry = loadSuites().get(name);
    if (!entry) return error(c, 404, `benchmark suite not found: ${name}`);
    return c.json(toDetail(entry.suite));
  });

  app.post(API_ROUTES.benchmarkRun, async (c) => {
    const authErr = mayMutateBenchmarks(c, replica);
    if (authErr) return authErr;
    const name = c.req.param("suite");
    if (!SUITE_NAME.test(name)) return error(c, 400, "invalid benchmark suite name");
    const entry = loadSuites().get(name);
    if (!entry) return error(c, 404, `benchmark suite not found: ${name}`);
    const report = await runBenchmarkSuite({
      suite: entry.suite,
      execute: opts.execute ?? deterministicFallbackExecute(),
      ...(opts.evaluators ? { evaluators: opts.evaluators } : {}),
      ...(opts.now ? { now: opts.now() } : {}),
    });
    reports.set(name, report);
    return c.json(report);
  });

  app.post(API_ROUTES.benchmarkCases, async (c) => {
    const authErr = mayMutateBenchmarks(c, replica);
    if (authErr) return authErr;
    const name = c.req.param("suite");
    if (!SUITE_NAME.test(name)) return error(c, 400, "invalid benchmark suite name");
    const entry = loadSuites().get(name);
    if (!entry) return error(c, 404, `benchmark suite not found: ${name}`);
    const parsed = await jsonBody(c, 64 * 1024);
    if (!parsed.ok) return parsed.response;
    const b = parsed.value as Partial<AddBenchmarkCaseRequest>;
    if (!isRecord(b) || typeof b.title !== "string" || !isRecord(b.expectedGates)) {
      return error(c, 400, "title and expectedGates are required");
    }
    const expectedGates: Record<string, "pass" | "fail"> = {};
    for (const [k, v] of Object.entries(b.expectedGates)) {
      if (v === "pass" || v === "fail") expectedGates[k] = v;
    }
    const added = appendCaseToBenchmarkSuite(entry.suite, {
      ...(typeof b.id === "string" ? { id: b.id } : {}),
      title: b.title,
      ...(typeof b.sourceRunId === "string" ? { sourceRunId: b.sourceRunId } : {}),
      ...(typeof b.repo === "string" ? { repo: b.repo } : {}),
      ...(typeof b.baseSha === "string" ? { baseSha: b.baseSha } : {}),
      ...(b.riskTier === "low" || b.riskTier === "medium" || b.riskTier === "high"
        ? { riskTier: b.riskTier }
        : {}),
      ...(b.split === "test" || b.split === "holdout" ? { split: b.split } : {}),
      expectedGates,
      ...(typeof b.successCriteria === "string" ? { successCriteria: b.successCriteria } : {}),
    });
    if (!added.ok) return error(c, 409, added.error);

    if (entry.filePath) {
      mkdirSync(benchDir!, { recursive: true });
      writeFileSync(entry.filePath, stringifyYaml(added.suite), "utf8");
    } else {
      memorySuites.set(name, added.suite);
    }
    return c.json(toDetail(added.suite), 201);
  });
}

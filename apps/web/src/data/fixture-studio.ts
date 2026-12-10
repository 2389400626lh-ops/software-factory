/**
 * In-memory fixture implementation of Config Studio and Benchmark Suites for demo/fixture mode.
 * Keeps `apps/web` fully interactive even without a running `factory up` backend.
 */
import type {
  AddBenchmarkCaseRequest,
  BenchmarkDetailResponse,
  BenchmarkListResponse,
  BenchmarkReportView,
  ConfigApplyRequest,
  ConfigApplyResponse,
  ConfigFileCategory,
  ConfigFileResponse,
  ConfigPlanChange,
  ConfigTestFilterRequest,
  ConfigTestFilterResponse,
  ConfigTreeEntry,
  ConfigValidateRequest,
  ConfigValidateResponse,
  PruneResourcesRequest,
  PruneResourcesResponse,
  QuickCommandsResponse,
  QuickCommandView,
  ResourcesResponse,
  Sha256,
  Timestamp,
  WorktreeResourceView,
} from "@agentrail/contracts";
import type { BenchmarksClient, ConfigStudioClient, ResourcesClient, Result } from "./client.ts";
import type {
  ConfigRehearsal,
  ConfigRehearseRequest,
  ConfigRehearseResponse,
  ConfigTreeWithRevision,
} from "./config-rehearse.ts";

const FAKE_DIGEST = `sha256:${"c".repeat(64)}` as Sha256;

/** A stable stand-in digest for demo mode (FNV-1a, repeated to 64 hex digits). */
function demoDigest(text: string): Sha256 {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `sha256:${h.toString(16).padStart(8, "0").repeat(8)}` as Sha256;
}

/**
 * Demo-mode rehearsal: the built-in issue-to-PR path without the engine. Risk is high when a
 * label is `factory:high-risk`, or when the draft has a `tier: high` rule naming one of the
 * labels; a scenario with a failed gate pass retries implement once.
 */
function demoRehearsal(
  merged: ReadonlyMap<string, string>,
  req: ConfigRehearseRequest,
): ConfigRehearsal {
  const labels = req.labels ?? [];
  const config = [...merged.values()].join("\n");
  const ruled = labels.some((l) => config.includes(`l == '${l}'`) && /tier:\s*high/.test(config));
  const tier = labels.includes("factory:high-risk") || ruled ? "high" : "low";
  const retry = /gates:\s*\[\s*failed/.test(req.scenario ?? "");
  const stage = (id: string, kind: string, entered = true, attempt = 1) => ({
    stage: id,
    attempt,
    kind,
    entered,
    skippedReason: entered ? null : "when_false",
  });
  const low = tier === "low";
  return {
    workflow: {
      name: req.workflow ?? "dev.issue-to-pr",
      version: 1,
      file: "builtin:dev.issue-to-pr@1",
      configDigest: demoDigest(config),
    },
    workItem: { title: req.title, labels, repo: req.repo ?? "acme/app" },
    risk: [
      {
        tier,
        previousTier: null,
        setBy: tier === "high" ? "risk.classify[0]" : "risk.default",
      },
    ],
    status: "succeeded",
    reason: null,
    blocked: null,
    stages: [
      stage("triage", "agent"),
      stage("plan", "agent", !low),
      stage("plan_review", "approval", !low),
      stage("implement", "agent"),
      ...(retry ? [stage("implement", "agent", true, 2)] : []),
      stage("open_pr", "effect"),
      stage("review", "approval"),
      stage("mark_ready", "effect"),
      stage("merge", "effect"),
      stage("verify_live", "verify_live"),
    ],
    approvals: [
      ...(low
        ? []
        : [
            {
              stage: "plan_review",
              attempt: 1,
              policy: "plan_review",
              required: [{ group: "approvers", count: 1, eligible: ["user:requester"] }],
              approvers: ["resolver requester"],
              excludes: ["agent"],
              excluded: ["bot:factory[bot]"],
              decision: "approve",
              decidedBy: "user:requester",
              blocked: null,
            },
          ]),
      {
        stage: "review",
        attempt: 1,
        policy: low ? "review" : "review_high",
        required: [
          {
            group: "approvers",
            count: low ? 1 : 2,
            eligible: low ? ["user:owner"] : ["user:owner", "user:reviewer"],
          },
        ],
        approvers: ["resolver codeowners"],
        excludes: ["requester", "run_initiator", "agent", "last_pusher"],
        excluded: ["user:requester", "bot:factory[bot]"],
        decision: "approve",
        decidedBy: "user:owner",
        blocked: null,
      },
    ],
    gatePasses: [
      ...(retry
        ? [
            {
              stage: "implement",
              attempt: 1,
              outcome: "failed",
              stoppedAt: "tests",
              results: [{ gate: "tests", result: "fail" }],
            },
          ]
        : []),
      {
        stage: "implement",
        attempt: retry ? 2 : 1,
        outcome: "satisfied",
        stoppedAt: null,
        results: [
          { gate: "protected_paths", result: "pass" },
          { gate: "secret_scan", result: "pass" },
          { gate: "tests", result: "pass" },
        ],
      },
    ],
    retries: retry ? [{ stage: "implement", attempt: 2, cause: "gate_failed", gate: "tests" }] : [],
    people: [
      ...(low ? [] : [{ kind: "approve", stage: "plan_review" }]),
      { kind: "approve", stage: "review" },
    ],
    eventCount: low ? 48 : 61,
    replayMatches: true,
  };
}

const INITIAL_FILES: Record<
  string,
  {
    category: ConfigFileCategory;
    kind?: string;
    name?: string;
    format: "yaml" | "markdown";
    content: string;
  }
> = {
  "factory.yaml": {
    category: "factory",
    kind: "Factory",
    name: "acme-factory",
    format: "yaml",
    content: `apiVersion: factory/v1beta1
kind: Factory
metadata:
  name: acme-factory
spec:
  defaults:
    runner: default
    router: coding-tier
  pools:
    local:
      providers:
        - type: docker
          isolation: container
  routing:
    - default: local
  intake:
    sources:
      - id: github_bugs
        type: github.issue
        workflow: dev.issue-to-pr
        filter:
          labels: [bug, factory-ready]
      - id: linear_eng
        type: linear.issue
        workflow: dev.issue-to-pr
        filter:
          team: ENG
`,
  },
  "routers/coding-tier.yaml": {
    category: "routers",
    kind: "ModelRouter",
    name: "coding-tier",
    format: "yaml",
    content: `apiVersion: factory/v1beta1
kind: ModelRouter
metadata:
  name: coding-tier
  description: Route routine tasks to fast models and escalate high-risk or retried stages
spec:
  strategy: rules
  default:
    model: anthropic/claude-sonnet-4-5
    harness: claude-code
  fallbacks:
    - model: openai/gpt-5.1-codex
      harness: codex
  rules:
    - id: escalate_high_or_retry
      description: Use frontier reasoning on high risk or retries
      when: "risk.tier == 'high' || stage.retry_count > 0"
      target:
        model: anthropic/claude-opus-4-5
        harness: claude-code
    - id: docs_fast
      description: Lightweight model for docs-only updates
      when: "'docs' in work.labels"
      target:
        model: openai/gpt-4.1-mini
`,
  },
  "agents/implement.md": {
    category: "agents",
    kind: "Agent",
    name: "implement",
    format: "markdown",
    content: `---
name: implement
description: Implements the approved plan and ensures fail-to-pass tests succeed
router: coding-tier
permissions: workspace_write
---
Follow the approved plan closely, write focused tests first, and verify every gate before submitting.
`,
  },
  "benchmarks/issue-to-pr-core.yaml": {
    category: "benchmarks",
    kind: "BenchmarkSuite",
    name: "issue-to-pr-core",
    format: "yaml",
    content: `apiVersion: factory/v1beta1
kind: BenchmarkSuite
metadata:
  name: issue-to-pr-core
  description: Compare static models against tiered model routing on recent issues
spec:
  workflow: dev.issue-to-pr
  repetitions: 3
  variants:
    - id: mini
      label: GPT-4.1 Mini
      harness: codex
      model: openai/gpt-4.1-mini
    - id: tiered_router
      label: Tiered Router (coding-tier)
      harness: claude-code
      router: coding-tier
    - id: sonnet_baseline
      label: Claude Sonnet 4.5
      baseline: true
      harness: claude-code
      model: anthropic/claude-sonnet-4-5
    - id: codex_frontier
      label: GPT-5.1 Codex
      harness: codex
      model: openai/gpt-5.1-codex
    - id: opus_frontier
      label: Claude Opus 4.5
      harness: claude-code
      model: anthropic/claude-opus-4-5
  cases:
    - id: auth-refresh-race
      title: Fix concurrent OAuth token refresh race
      source_run_id: r_demo_1
      risk_tier: high
      split: test
      expected_gates:
        unit_tests: pass
        fail_to_pass: pass
        secret_scan: pass
    - id: webhook-dedupe-window
      title: Enforce idempotent webhook delivery window
      source_run_id: r_demo_2
      risk_tier: medium
      split: test
      expected_gates:
        unit_tests: pass
        fail_to_pass: pass
        secret_scan: pass
    - id: cli-help-docs
      title: Document factory simulate router flags
      risk_tier: low
      split: holdout
      expected_gates:
        unit_tests: pass
        secret_scan: pass
`,
  },
};

function seedBenchmarkReport(): BenchmarkReportView {
  return {
    suite: "issue-to-pr-core",
    workflow: "dev.issue-to-pr",
    generatedAt: "2026-12-06T05:00:00.000Z" as Timestamp,
    reportDigest: `sha256:${"b".repeat(64)}` as Sha256,
    repetitions: 3,
    totalCases: 3,
    frontiers: {
      costVsQuality: ["mini", "tiered_router", "opus_frontier"],
      latencyVsQuality: ["mini", "tiered_router", "opus_frontier"],
    },
    recommendations: {
      bestQuality: "opus_frontier",
      bestValue: "tiered_router",
      fastestPassing: "tiered_router",
    },
    evaluatorsUsed: ["builtin_gates"],
    variants: [
      {
        id: "mini",
        label: "GPT-4.1 Mini",
        baseline: false,
        harness: "codex",
        model: "openai/gpt-4.1-mini",
        repetitions: 3,
        casesEvaluated: 3,
        casesPassed: 2,
        qualityScore: 0.62,
        qualityCiHalfWidth: 0.09,
        medianCostUsd: 0.42,
        p95CostUsd: 0.58,
        medianLatencyMs: 11_000,
        p95LatencyMs: 16_000,
        medianHumanReviewMs: 145_000,
        costPerAcceptedUsd: 0.68,
        paretoCostQuality: true,
        paretoLatencyQuality: true,
        gateFailures: { fail_to_pass: 3 },
        cases: [
          {
            caseId: "auth-refresh-race",
            title: "Fix concurrent OAuth token refresh race",
            split: "test",
            passed: false,
            score: 2,
            possible: 3,
            costUsd: 0.55,
            latencyMs: 14_000,
            gateResults: { unit_tests: "pass", fail_to_pass: "fail", secret_scan: "pass" },
          },
          {
            caseId: "webhook-dedupe-window",
            title: "Enforce idempotent webhook delivery window",
            split: "test",
            passed: true,
            score: 3,
            possible: 3,
            costUsd: 0.42,
            latencyMs: 11_000,
            gateResults: { unit_tests: "pass", fail_to_pass: "pass", secret_scan: "pass" },
          },
          {
            caseId: "cli-help-docs",
            title: "Document factory simulate router flags",
            split: "holdout",
            passed: true,
            score: 2,
            possible: 2,
            costUsd: 0.19,
            latencyMs: 7_500,
            gateResults: { unit_tests: "pass", secret_scan: "pass" },
          },
        ],
      },
      {
        id: "tiered_router",
        label: "Tiered Router (coding-tier)",
        baseline: false,
        harness: "claude-code",
        router: "coding-tier",
        repetitions: 3,
        casesEvaluated: 3,
        casesPassed: 3,
        qualityScore: 0.93,
        qualityCiHalfWidth: 0.04,
        medianCostUsd: 1.18,
        p95CostUsd: 1.85,
        medianLatencyMs: 16_500,
        p95LatencyMs: 24_000,
        medianHumanReviewMs: 82_000,
        costPerAcceptedUsd: 1.27,
        paretoCostQuality: true,
        paretoLatencyQuality: true,
        gateFailures: {},
        cases: [
          {
            caseId: "auth-refresh-race",
            title: "Fix concurrent OAuth token refresh race",
            split: "test",
            passed: true,
            score: 3,
            possible: 3,
            costUsd: 1.85,
            latencyMs: 23_000,
            gateResults: { unit_tests: "pass", fail_to_pass: "pass", secret_scan: "pass" },
          },
          {
            caseId: "webhook-dedupe-window",
            title: "Enforce idempotent webhook delivery window",
            split: "test",
            passed: true,
            score: 3,
            possible: 3,
            costUsd: 1.18,
            latencyMs: 16_500,
            gateResults: { unit_tests: "pass", fail_to_pass: "pass", secret_scan: "pass" },
          },
          {
            caseId: "cli-help-docs",
            title: "Document factory simulate router flags",
            split: "holdout",
            passed: true,
            score: 2,
            possible: 2,
            costUsd: 0.24,
            latencyMs: 8_200,
            gateResults: { unit_tests: "pass", secret_scan: "pass" },
          },
        ],
      },
      {
        id: "sonnet_baseline",
        label: "Claude Sonnet 4.5",
        baseline: true,
        harness: "claude-code",
        model: "anthropic/claude-sonnet-4-5",
        repetitions: 3,
        casesEvaluated: 3,
        casesPassed: 3,
        qualityScore: 0.86,
        qualityCiHalfWidth: 0.05,
        medianCostUsd: 2.15,
        p95CostUsd: 2.7,
        medianLatencyMs: 22_000,
        p95LatencyMs: 29_000,
        medianHumanReviewMs: 98_000,
        costPerAcceptedUsd: 2.5,
        paretoCostQuality: false,
        paretoLatencyQuality: false,
        gateFailures: { fail_to_pass: 1 },
        cases: [
          {
            caseId: "auth-refresh-race",
            title: "Fix concurrent OAuth token refresh race",
            split: "test",
            passed: true,
            score: 2.7,
            possible: 3,
            costUsd: 2.6,
            latencyMs: 28_000,
            gateResults: { unit_tests: "pass", fail_to_pass: "pass", secret_scan: "pass" },
          },
          {
            caseId: "webhook-dedupe-window",
            title: "Enforce idempotent webhook delivery window",
            split: "test",
            passed: true,
            score: 3,
            possible: 3,
            costUsd: 2.15,
            latencyMs: 22_000,
            gateResults: { unit_tests: "pass", fail_to_pass: "pass", secret_scan: "pass" },
          },
          {
            caseId: "cli-help-docs",
            title: "Document factory simulate router flags",
            split: "holdout",
            passed: true,
            score: 2,
            possible: 2,
            costUsd: 1.4,
            latencyMs: 15_000,
            gateResults: { unit_tests: "pass", secret_scan: "pass" },
          },
        ],
      },
      {
        id: "codex_frontier",
        label: "GPT-5.1 Codex",
        baseline: false,
        harness: "codex",
        model: "openai/gpt-5.1-codex",
        repetitions: 3,
        casesEvaluated: 3,
        casesPassed: 3,
        qualityScore: 0.89,
        qualityCiHalfWidth: 0.05,
        medianCostUsd: 2.65,
        p95CostUsd: 3.1,
        medianLatencyMs: 25_000,
        p95LatencyMs: 32_000,
        medianHumanReviewMs: 92_000,
        costPerAcceptedUsd: 2.98,
        paretoCostQuality: false,
        paretoLatencyQuality: false,
        gateFailures: { unit_tests: 1 },
        cases: [
          {
            caseId: "auth-refresh-race",
            title: "Fix concurrent OAuth token refresh race",
            split: "test",
            passed: true,
            score: 3,
            possible: 3,
            costUsd: 3.0,
            latencyMs: 30_000,
            gateResults: { unit_tests: "pass", fail_to_pass: "pass", secret_scan: "pass" },
          },
          {
            caseId: "webhook-dedupe-window",
            title: "Enforce idempotent webhook delivery window",
            split: "test",
            passed: true,
            score: 2.7,
            possible: 3,
            costUsd: 2.65,
            latencyMs: 25_000,
            gateResults: { unit_tests: "pass", fail_to_pass: "pass", secret_scan: "pass" },
          },
          {
            caseId: "cli-help-docs",
            title: "Document factory simulate router flags",
            split: "holdout",
            passed: true,
            score: 2,
            possible: 2,
            costUsd: 1.8,
            latencyMs: 18_000,
            gateResults: { unit_tests: "pass", secret_scan: "pass" },
          },
        ],
      },
      {
        id: "opus_frontier",
        label: "Claude Opus 4.5",
        baseline: false,
        harness: "claude-code",
        model: "anthropic/claude-opus-4-5",
        repetitions: 3,
        casesEvaluated: 3,
        casesPassed: 3,
        qualityScore: 0.97,
        qualityCiHalfWidth: 0.03,
        medianCostUsd: 4.35,
        p95CostUsd: 5.2,
        medianLatencyMs: 36_000,
        p95LatencyMs: 44_000,
        medianHumanReviewMs: 74_000,
        costPerAcceptedUsd: 4.48,
        paretoCostQuality: true,
        paretoLatencyQuality: true,
        gateFailures: {},
        cases: [
          {
            caseId: "auth-refresh-race",
            title: "Fix concurrent OAuth token refresh race",
            split: "test",
            passed: true,
            score: 3,
            possible: 3,
            costUsd: 5.1,
            latencyMs: 42_000,
            gateResults: { unit_tests: "pass", fail_to_pass: "pass", secret_scan: "pass" },
          },
          {
            caseId: "webhook-dedupe-window",
            title: "Enforce idempotent webhook delivery window",
            split: "test",
            passed: true,
            score: 3,
            possible: 3,
            costUsd: 4.35,
            latencyMs: 36_000,
            gateResults: { unit_tests: "pass", fail_to_pass: "pass", secret_scan: "pass" },
          },
          {
            caseId: "cli-help-docs",
            title: "Document factory simulate router flags",
            split: "holdout",
            passed: true,
            score: 2,
            possible: 2,
            costUsd: 2.9,
            latencyMs: 25_000,
            gateResults: { unit_tests: "pass", secret_scan: "pass" },
          },
        ],
      },
    ],
  };
}

function inferCategory(path: string): ConfigFileCategory {
  if (path === "factory.yaml") return "factory";
  const top = path.split("/")[0];
  if (
    top === "routers" ||
    top === "workflows" ||
    top === "agents" ||
    top === "benchmarks" ||
    top === "gates" ||
    top === "approvals" ||
    top === "runners" ||
    top === "profiles" ||
    top === "pools"
  ) {
    return top;
  }
  return "other";
}

export function createFixtureStudio(): {
  configStudio: ConfigStudioClient;
  benchmarks: BenchmarksClient;
  resources: ResourcesClient;
  listQuickCommands: () => Promise<Result<QuickCommandsResponse>>;
} {
  const files = new Map(Object.entries(INITIAL_FILES).map(([k, v]) => [k, { ...v }]));
  /** What the demo "coordinator" loaded at startup: the initial files. */
  const running = new Map(
    Object.entries(INITIAL_FILES).map(([k, v]) => [k, demoDigest(v.content)]),
  );
  const loadedAt = new Date().toISOString();
  const treeDigest = (digests: ReadonlyMap<string, Sha256>) =>
    demoDigest(
      [...digests.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([p, d]) => `${p} ${d}\n`)
        .join(""),
    );
  let report: BenchmarkReportView = seedBenchmarkReport();
  const cases: BenchmarkDetailResponse["cases"] = [
    {
      id: "auth-refresh-race",
      title: "Fix concurrent OAuth token refresh race",
      sourceRunId: "r_demo_1",
      split: "test",
      riskTier: "high",
      expectedGates: { unit_tests: "pass", fail_to_pass: "pass", secret_scan: "pass" },
    },
    {
      id: "webhook-dedupe-window",
      title: "Enforce idempotent webhook delivery window",
      sourceRunId: "r_demo_2",
      split: "test",
      riskTier: "medium",
      expectedGates: { unit_tests: "pass", fail_to_pass: "pass", secret_scan: "pass" },
    },
    {
      id: "cli-help-docs",
      title: "Document factory simulate router flags",
      split: "holdout",
      riskTier: "low",
      expectedGates: { unit_tests: "pass", secret_scan: "pass" },
    },
  ];

  const computeChanges = (
    edits: readonly { path: string; content: string }[],
  ): ConfigPlanChange[] =>
    edits.map((e) => {
      const prev = files.get(e.path)?.content;
      const action: ConfigPlanChange["action"] =
        prev === undefined ? "create" : prev === e.content ? "unchanged" : "update";
      const diff =
        action === "unchanged"
          ? ""
          : prev === undefined
            ? e.content
                .split("\n")
                .map((l) => `+ ${l}`)
                .join("\n")
            : `- ${prev.split("\n").length} lines\n+ ${e.content.split("\n").length} lines`;
      return { path: e.path, action, diff };
    });

  const configStudio: ConfigStudioClient = {
    async tree(): Promise<Result<ConfigTreeWithRevision>> {
      const entries: ConfigTreeEntry[] = [...files.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, f]) => ({
          path,
          category: f.category,
          ...(f.kind ? { kind: f.kind } : {}),
          ...(f.name ? { name: f.name } : {}),
          format: f.format,
          digest: demoDigest(f.content),
          sizeBytes: f.content.length,
        }));
      const saved = new Map(entries.map((e) => [e.path, e.digest] as const));
      const changedPaths = [
        ...entries.filter((e) => running.get(e.path) !== e.digest).map((e) => e.path),
        ...[...running.keys()].filter((p) => !saved.has(p)),
      ].sort();
      return {
        ok: true,
        value: {
          root: ".factory",
          writable: true,
          supportedModes: ["atomic", "pr"],
          defaultMode: "atomic",
          entries,
          revision: {
            running: treeDigest(running),
            saved: treeDigest(saved),
            inSync: changedPaths.length === 0,
            changedPaths,
            loadedAt,
          },
        },
      };
    },
    async readFile(path: string): Promise<Result<ConfigFileResponse>> {
      const f = files.get(path);
      if (!f) return { ok: false, error: `Config file not found: ${path}` };
      return {
        ok: true,
        value: {
          path,
          category: f.category,
          ...(f.kind ? { kind: f.kind } : {}),
          format: f.format,
          digest: FAKE_DIGEST,
          content: f.content,
        },
      };
    },
    async validate(req: ConfigValidateRequest): Promise<Result<ConfigValidateResponse>> {
      const diagnostics: ConfigValidateResponse["diagnostics"] = [];
      for (const f of req.files) {
        if (!f.content.trim()) {
          diagnostics.push({
            severity: "error",
            path: f.path,
            pointer: "",
            code: "empty",
            message: "Configuration file must not be empty.",
          });
        }
        if (f.path.startsWith("routers/") && /\*/.test(f.content)) {
          diagnostics.push({
            severity: "error",
            path: f.path,
            pointer: "/spec",
            code: "pattern",
            message: "ModelRouter targets must use concrete <vendor>/<model> names without '*'.",
          });
        }
      }
      return {
        ok: true,
        value: {
          ok: diagnostics.length === 0,
          diagnostics,
          changes: computeChanges(req.files),
        },
      };
    },
    async testFilter(req: ConfigTestFilterRequest): Promise<Result<ConfigTestFilterResponse>> {
      const labels =
        req.workItem?.labels ??
        (Array.isArray(req.payload.labels) ? (req.payload.labels as string[]) : []);
      const isGithub = req.source === "github.issue";
      const hasLabel = labels.includes("bug") || labels.includes("factory-ready");
      const isHighOrRetry = req.workItem?.riskTier === "high" || (req.stage?.retryCount ?? 0) > 0;
      const isDocs = labels.includes("docs");
      return {
        ok: true,
        value: {
          matches: [
            {
              id: "github_bugs",
              sourceType: "github.issue",
              workflow: "dev.issue-to-pr",
              matched: isGithub && hasLabel,
              reasons: !isGithub
                ? [`Source type github.issue does not match ${req.source}`]
                : hasLabel
                  ? [`labels matched (${JSON.stringify(labels)})`]
                  : [`labels did not match any of ["bug","factory-ready"]`],
            },
            {
              id: "linear_eng",
              sourceType: "linear.issue",
              workflow: "dev.issue-to-pr",
              matched: req.source === "linear.issue",
              reasons:
                req.source === "linear.issue"
                  ? ["Source type matched linear.issue"]
                  : [`Source type linear.issue does not match ${req.source}`],
            },
          ],
          routers: [
            {
              router: "coding-tier",
              ok: true,
              decision: {
                routerName: "coding-tier",
                routerDigest: FAKE_DIGEST,
                strategy: "rules",
                matchedRoute: isHighOrRetry
                  ? "rule:escalate_high_or_retry"
                  : isDocs
                    ? "rule:docs_fast"
                    : "default",
                resolvedModel: isHighOrRetry
                  ? "anthropic/claude-opus-4-5"
                  : isDocs
                    ? "openai/gpt-4.1-mini"
                    : "anthropic/claude-sonnet-4-5",
                resolvedHarness: isDocs ? undefined : "claude-code",
                fallbackUsed: false,
                reason: isHighOrRetry
                  ? "Matched rule escalate_high_or_retry (Use frontier reasoning on high risk or retries)"
                  : isDocs
                    ? "Matched rule docs_fast (Lightweight model for docs-only updates)"
                    : "No rule matched; using router default target",
              },
            },
          ],
        },
      };
    },
    async apply(req: ConfigApplyRequest): Promise<Result<ConfigApplyResponse>> {
      const mode = req.mode ?? "atomic";
      const changes = computeChanges(req.files);
      const changed = changes.some((c) => c.action !== "unchanged");
      if (mode === "pr") {
        return {
          ok: true,
          value: {
            ok: true,
            mode: "pr",
            changed,
            changes,
            pr: {
              branch: req.branch ?? "factory/config-studio-demo",
              title: req.prTitle ?? "chore(factory): update configuration via Config Studio",
              status: "prepared",
            },
          },
        };
      }
      for (const f of req.files) {
        files.set(f.path, {
          category: inferCategory(f.path),
          format: f.path.endsWith(".md") ? "markdown" : "yaml",
          content: f.content,
        });
      }
      return { ok: true, value: { ok: true, mode: "atomic", changed, changes } };
    },
    async rehearse(req: ConfigRehearseRequest): Promise<Result<ConfigRehearseResponse>> {
      const edits = req.files ?? [];
      const changes = computeChanges(edits);
      const diagnostics: ConfigRehearseResponse["diagnostics"] = edits
        .filter((f) => !f.content.trim())
        .map((f) => ({
          severity: "error" as const,
          path: f.path,
          pointer: "",
          code: "empty",
          message: "Configuration file must not be empty.",
        }));
      const draft = changes.some((c) => c.action !== "unchanged");
      if (diagnostics.length > 0) {
        return { ok: true, value: { ok: false, diagnostics, changes, draft } };
      }
      const merged = new Map([...files.entries()].map(([k, v]) => [k, v.content] as const));
      for (const f of edits) merged.set(f.path, f.content);
      return {
        ok: true,
        value: { ok: true, diagnostics, changes, draft, rehearsal: demoRehearsal(merged, req) },
      };
    },
  };

  const detail = (): BenchmarkDetailResponse => ({
    name: "issue-to-pr-core",
    description: "Compare static models against tiered model routing on recent issues",
    workflow: "dev.issue-to-pr",
    repetitions: 3,
    cases: [...cases],
    variants: report.variants.map((v) => ({
      id: v.id,
      label: v.label,
      baseline: v.baseline,
      ...(v.harness ? { harness: v.harness } : {}),
      ...(v.model ? { model: v.model } : {}),
      ...(v.router ? { router: v.router } : {}),
    })),
    report,
  });

  const benchmarks: BenchmarksClient = {
    async list(): Promise<Result<BenchmarkListResponse>> {
      return {
        ok: true,
        value: {
          suites: [
            {
              name: "issue-to-pr-core",
              description: "Compare static models against tiered model routing on recent issues",
              workflow: "dev.issue-to-pr",
              variantCount: report.variants.length,
              caseCount: cases.length,
              repetitions: 3,
              latestReport: {
                generatedAt: report.generatedAt,
                reportDigest: report.reportDigest,
                recommendations: report.recommendations,
                frontiers: report.frontiers,
              },
            },
          ],
        },
      };
    },
    async get(suite: string): Promise<Result<BenchmarkDetailResponse>> {
      if (suite !== "issue-to-pr-core") return { ok: false, error: `Unknown suite: ${suite}` };
      return { ok: true, value: detail() };
    },
    async run(suite: string): Promise<Result<BenchmarkReportView>> {
      if (suite !== "issue-to-pr-core") return { ok: false, error: `Unknown suite: ${suite}` };
      report = {
        ...report,
        generatedAt: new Date().toISOString() as Timestamp,
        totalCases: cases.length,
      };
      return { ok: true, value: report };
    },
    async addCase(
      suite: string,
      req: AddBenchmarkCaseRequest,
    ): Promise<Result<BenchmarkDetailResponse>> {
      if (suite !== "issue-to-pr-core") return { ok: false, error: `Unknown suite: ${suite}` };
      const id =
        req.id?.trim() ||
        req.title
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 48) ||
        `case-${cases.length + 1}`;
      if (cases.some((c) => c.id === id)) {
        return { ok: false, error: `Case ${id} already exists in suite` };
      }
      cases.push({
        id,
        title: req.title,
        ...(req.sourceRunId ? { sourceRunId: req.sourceRunId } : {}),
        split: req.split ?? "test",
        ...(req.riskTier ? { riskTier: req.riskTier } : {}),
        expectedGates: req.expectedGates,
      });
      return { ok: true, value: detail() };
    },
  };

  const quickCommands: QuickCommandView[] = [
    {
      id: "fix-failing-ci",
      label: "Fix Failing CI",
      description: "Reproduce failing check logs locally and ship a minimal regression-tested fix.",
      workflow: "issue-to-pr",
      titleTemplate: "Fix CI failure: ",
      prompt:
        "Inspect the failing CI logs, reproduce the failure locally, implement the smallest safe fix, and add a targeted regression test.",
      riskTier: "low",
      labels: ["ci", "bug"],
    },
    {
      id: "security-dep-bump",
      label: "Security Dependency Audit",
      description:
        "Upgrade vulnerable packages, verify lockfile integrity, and run full test suite.",
      workflow: "issue-to-pr",
      titleTemplate: "chore(security): bump ",
      prompt:
        "Audit outdated or vulnerable dependencies, upgrade to patched versions without breaking public APIs, and verify all verification gates pass.",
      riskTier: "medium",
      labels: ["security", "dependencies"],
    },
    {
      id: "add-regression-test",
      label: "Add Regression Coverage",
      description: "Write targeted unit & property tests for an uncovered edge case.",
      workflow: "issue-to-pr",
      titleTemplate: "test: cover ",
      prompt:
        "Add deterministic unit tests and fast-check property tests covering the reported edge case without changing production behavior.",
      riskTier: "low",
      labels: ["tests"],
    },
  ];

  let worktrees: WorktreeResourceView[] = [
    {
      path: "/workspace/software-factory",
      branch: "main",
      head: "c5687a5d",
      main: true,
      prunable: false,
      stale: false,
      sizeBytes: 0,
      lastModifiedAt: "2026-12-06T04:00:00Z" as Timestamp,
    },
    {
      path: "/workspace/.factory-worktrees/r_01J_active",
      branch: "factory/r_01J_active",
      head: "a1b2c3d4",
      main: false,
      prunable: false,
      stale: false,
      activeRunId: "r_demo_running",
      sizeBytes: 184 * 1024 * 1024,
      lastModifiedAt: "2026-12-06T05:45:00Z" as Timestamp,
    },
    {
      path: "/workspace/.factory-worktrees/r_01J_stale_1",
      branch: "factory/r_01J_stale_1",
      head: "9f8e7d6c",
      main: false,
      prunable: false,
      stale: true,
      sizeBytes: 412 * 1024 * 1024,
      lastModifiedAt: "2026-12-03T18:20:00Z" as Timestamp,
    },
    {
      path: "/workspace/.factory-worktrees/r_01J_stale_2",
      branch: "factory/r_01J_stale_2",
      head: "4d3c2b1a",
      main: false,
      prunable: true,
      stale: true,
      sizeBytes: 268 * 1024 * 1024,
      lastModifiedAt: "2026-12-02T11:10:00Z" as Timestamp,
    },
  ];

  const sharedCaches: ResourcesResponse["sharedCaches"] = [
    { path: "node_modules", strategy: "cow", exists: true, sizeBytes: 620 * 1024 * 1024 },
    { path: ".turbo/cache", strategy: "cow", exists: true, sizeBytes: 145 * 1024 * 1024 },
  ];

  const resources: ResourcesClient = {
    async get(): Promise<Result<ResourcesResponse>> {
      const totalBytes = worktrees.reduce((sum, w) => sum + w.sizeBytes, 0);
      const reclaimableBytes = worktrees
        .filter((w) => w.stale)
        .reduce((sum, w) => sum + w.sizeBytes, 0);
      return {
        ok: true,
        value: {
          scannedAt: new Date().toISOString() as Timestamp,
          repoRoot: "/workspace/software-factory",
          totalWorktrees: worktrees.length,
          staleWorktrees: worktrees.filter((w) => w.stale).length,
          totalBytes,
          reclaimableBytes,
          sharedCaches,
          worktrees: [...worktrees],
        },
      };
    },
    async prune(req: PruneResourcesRequest = {}): Promise<Result<PruneResourcesResponse>> {
      const dryRun = req.dryRun === true;
      const requested = req.paths ? new Set(req.paths) : null;
      const pruned: string[] = [];
      const skipped: { path: string; reason: string }[] = [];
      let reclaimedBytes = 0;
      const keep: WorktreeResourceView[] = [];
      for (const wt of worktrees) {
        if (requested && !requested.has(wt.path)) {
          keep.push(wt);
          continue;
        }
        if (wt.main) {
          if (requested) skipped.push({ path: wt.path, reason: "main worktree cannot be pruned" });
          keep.push(wt);
          continue;
        }
        if (wt.activeRunId) {
          skipped.push({ path: wt.path, reason: `bound to active run ${wt.activeRunId}` });
          keep.push(wt);
          continue;
        }
        if (!requested && !wt.stale) {
          keep.push(wt);
          continue;
        }
        pruned.push(wt.path);
        reclaimedBytes += wt.sizeBytes;
        if (dryRun) keep.push(wt);
      }
      if (!dryRun) worktrees = keep;
      return {
        ok: true,
        value: { ok: true, dryRun, pruned, skipped, reclaimedBytes },
      };
    },
  };

  const listQuickCommands = async (): Promise<Result<QuickCommandsResponse>> => ({
    ok: true,
    value: { commands: quickCommands },
  });

  return { configStudio, benchmarks, resources, listQuickCommands };
}

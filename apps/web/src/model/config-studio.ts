/**
 * Pure models for the Web Config Studio (ADR-0028).
 * Zero React/DOM imports so unit tests run identically under Node 24 Vitest and Bun.
 */
import type { ConfigFileCategory, ConfigTreeEntry } from "@agentrail/contracts";

export interface RouterRuleDraft {
  id: string;
  description: string;
  when: string;
  model: string;
  harness: string;
}

export interface RouterFormDraft {
  name: string;
  description: string;
  strategy: "rules" | "classifier";
  defaultModel: string;
  defaultHarness: string;
  fallbacks: Array<{ model: string; harness: string }>;
  rules: RouterRuleDraft[];
  classifierModel: string;
  classifierPrompt: string;
  classifierRoutes: Array<{ label: string; model: string; harness: string }>;
}

export const CATEGORY_ORDER: readonly ConfigFileCategory[] = [
  "factory",
  "routers",
  "workflows",
  "agents",
  "benchmarks",
  "gates",
  "approvals",
  "runners",
  "profiles",
  "pools",
  "other",
];

export const CATEGORY_LABELS: Record<ConfigFileCategory, string> = {
  factory: "Factory",
  routers: "Model routers",
  workflows: "Workflows",
  agents: "Agents",
  benchmarks: "Benchmarks",
  gates: "Gates",
  approvals: "Approvals",
  runners: "Runners",
  profiles: "Profiles",
  pools: "Pools",
  other: "Other",
};

export function groupConfigTree(
  entries: readonly ConfigTreeEntry[],
): Array<{ category: ConfigFileCategory; label: string; entries: ConfigTreeEntry[] }> {
  const byCat = new Map<ConfigFileCategory, ConfigTreeEntry[]>();
  for (const entry of entries) {
    const list = byCat.get(entry.category) ?? [];
    list.push(entry);
    byCat.set(entry.category, list);
  }
  return CATEGORY_ORDER.filter((cat) => (byCat.get(cat)?.length ?? 0) > 0).map((cat) => ({
    category: cat,
    label: CATEGORY_LABELS[cat],
    entries: [...(byCat.get(cat) ?? [])].sort((a, b) => a.path.localeCompare(b.path)),
  }));
}

export function defaultRouterDraft(name = "tiered-coding"): RouterFormDraft {
  return {
    name,
    description: "Route routine tasks to fast models and escalate high-risk or retried stages.",
    strategy: "rules",
    defaultModel: "anthropic/claude-sonnet-4-5",
    defaultHarness: "claude-code",
    fallbacks: [{ model: "openai/gpt-5.1-codex", harness: "codex" }],
    rules: [
      {
        id: "escalate_high_or_retry",
        description: "Escalate high-risk work or gate retries",
        when: "risk.tier == 'high' || stage.retry_count > 0",
        model: "anthropic/claude-opus-4-5",
        harness: "claude-code",
      },
      {
        id: "docs_fast",
        description: "Fast path for documentation tasks",
        when: "'docs' in work.labels",
        model: "openai/gpt-4.1-mini",
        harness: "",
      },
    ],
    classifierModel: "openai/gpt-4.1-mini",
    classifierPrompt: "Classify the task complexity as simple or complex.",
    classifierRoutes: [
      { label: "simple", model: "openai/gpt-4.1-mini", harness: "" },
      { label: "complex", model: "anthropic/claude-opus-4-5", harness: "claude-code" },
    ],
  };
}

function yamlStr(value: string): string {
  return JSON.stringify(value);
}

/** Deterministic YAML serializer for a ModelRouter form draft (no external YAML dep in web). */
export function serializeRouterDraft(draft: RouterFormDraft): string {
  const lines: string[] = [
    "apiVersion: factory/v1beta1",
    "kind: ModelRouter",
    "metadata:",
    `  name: ${draft.name.trim() || "custom-router"}`,
  ];
  if (draft.description.trim()) {
    lines.push(`  description: ${yamlStr(draft.description.trim())}`);
  }
  lines.push("spec:");
  lines.push(`  strategy: ${draft.strategy}`);
  lines.push("  default:");
  lines.push(`    model: ${draft.defaultModel.trim() || "anthropic/claude-sonnet-4-5"}`);
  if (draft.defaultHarness.trim()) {
    lines.push(`    harness: ${draft.defaultHarness.trim()}`);
  }
  const cleanFallbacks = draft.fallbacks.filter((f) => f.model.trim().length > 0);
  if (cleanFallbacks.length > 0) {
    lines.push("  fallbacks:");
    for (const fb of cleanFallbacks) {
      lines.push(`    - model: ${fb.model.trim()}`);
      if (fb.harness.trim()) lines.push(`      harness: ${fb.harness.trim()}`);
    }
  }
  const cleanRules = draft.rules.filter((r) => r.id.trim() && r.when.trim() && r.model.trim());
  if (cleanRules.length > 0) {
    lines.push("  rules:");
    for (const rule of cleanRules) {
      lines.push(`    - id: ${rule.id.trim()}`);
      if (rule.description.trim()) {
        lines.push(`      description: ${yamlStr(rule.description.trim())}`);
      }
      lines.push(`      when: ${yamlStr(rule.when.trim())}`);
      lines.push("      target:");
      lines.push(`        model: ${rule.model.trim()}`);
      if (rule.harness.trim()) lines.push(`        harness: ${rule.harness.trim()}`);
    }
  }
  if (draft.strategy === "classifier") {
    lines.push("  classifier:");
    lines.push(`    model: ${draft.classifierModel.trim() || "openai/gpt-4.1-mini"}`);
    lines.push(`    prompt: ${yamlStr(draft.classifierPrompt.trim() || "Classify complexity.")}`);
    lines.push("    timeout: 5s");
    lines.push("    max_tokens: 128");
    lines.push("    routes:");
    const routes = draft.classifierRoutes.filter((r) => r.label.trim() && r.model.trim());
    for (const route of routes.length > 0
      ? routes
      : [{ label: "default_tier", model: draft.defaultModel.trim(), harness: "" }]) {
      lines.push(`      - label: ${route.label.trim()}`);
      lines.push("        target:");
      lines.push(`          model: ${route.model.trim()}`);
      if (route.harness.trim()) lines.push(`          harness: ${route.harness.trim()}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function newAgentTemplate(name = "reviewer", router?: string): string {
  return `---
name: ${name}
description: Reviews changes and verifies acceptance criteria
${router ? `router: ${router}` : "model: anthropic/claude-sonnet-4-5"}
permissions: read_only
---
Inspect the diff against the work item and report blocking findings with file and line numbers.
`;
}

export function newBenchmarkTemplate(name = "issue-to-pr-bench"): string {
  return `apiVersion: factory/v1beta1
kind: BenchmarkSuite
metadata:
  name: ${name}
  description: Compare model and router tradeoffs on representative tasks
spec:
  workflow: dev.issue-to-pr
  repetitions: 3
  variants:
    - id: baseline_sonnet
      label: Sonnet baseline
      baseline: true
      harness: claude-code
      model: anthropic/claude-sonnet-4-5
    - id: tiered_router
      label: Tiered router
      harness: claude-code
      router: coding-tier
  cases:
    - id: sample-auth-bug
      title: Fix token expiry edge case
      split: test
      expected_gates:
        unit_tests: pass
        secret_scan: pass
`;
}

/** Builds a ready-to-validate router file when promoting a winning variant from Benchmarks. */
export function buildPromoteConfigPatch(input: {
  variantId: string;
  label: string;
  model?: string;
  router?: string;
  harness?: string;
}): { path: string; content: string } {
  if (input.router) {
    return {
      path: `routers/${input.router}.yaml`,
      content: serializeRouterDraft(defaultRouterDraft(input.router)),
    };
  }
  const safeName = `promoted-${input.variantId.replace(/[^a-z0-9_-]/gi, "-").toLowerCase()}`;
  const draft = defaultRouterDraft(safeName);
  draft.description = `Promoted from benchmark winner ${input.label}`;
  draft.defaultModel = input.model ?? draft.defaultModel;
  draft.defaultHarness = input.harness ?? "";
  return {
    path: `routers/${safeName}.yaml`,
    content: serializeRouterDraft(draft),
  };
}

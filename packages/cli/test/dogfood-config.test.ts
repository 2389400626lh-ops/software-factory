/**
 * This repository's own `.factory/` (the dogfooding configuration, docs/dogfooding.md), so it
 * doesn't rot as the engine, the schemas and the default agents move: it validates with no
 * problems, `dev.issue-to-pr` v2 compiles with this repository's gates, runner, models and solo
 * approvals, the verify-only path is unchanged, and the workflow simulates to `merge`, through a
 * gate failure and through a plan approval.
 *
 * It only reads the checkout: scenarios go to a temporary directory, and nothing runs.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_AGENT_FILES, DEFAULT_AGENTS, loadAgent } from "@agentrail/agent-stage";
import { createProtectedPathsEvaluator, type GateSpec } from "@agentrail/gates";
import { resolveVerifyPlan } from "@agentrail/verify";
import { compileFactory, readFactoryDir } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadFactoryConfig } from "../src/gate-config.ts";
import { runAsync } from "../src/main.ts";
import type { SimulateOutput } from "../src/simulate.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
const FACTORY = join(ROOT, ".factory");

/** The implement stage's gates, in the order they run. */
const AGENT_GATES = [
  "protected_paths",
  "diff_limits",
  "secret_scan",
  "tests",
  "typecheck",
  "lint",
  "fail_to_pass",
];

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "sf-p1-40-dogfood-"));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

async function compiled() {
  const docs = readFactoryDir(FACTORY);
  if (!docs.ok) throw new Error(JSON.stringify(docs.error));
  const result = await compileFactory(docs.value, {
    loadAgent: (name) => loadAgent(FACTORY, name),
  });
  if (!result.ok) throw new Error(JSON.stringify(result.error, null, 2));
  return result.value;
}

async function simulate(scenario?: string): Promise<SimulateOutput> {
  const args = ["simulate", ROOT, "--title", "Fix a typo in docs/ci.md", "--json"];
  if (scenario !== undefined) {
    const file = join(scratch, "scenario.yaml");
    writeFileSync(file, scenario);
    args.push("--scenario", file);
  }
  const out = await runAsync(args, { cwd: ROOT });
  if (out.code !== 0) throw new Error(out.stderr || out.stdout);
  return JSON.parse(out.stdout) as SimulateOutput;
}

const stagePath = (o: SimulateOutput) =>
  o.path.map((s) => (s.skipped ? `(${s.stage})` : `${s.stage}#${s.attempt}`));

describe("this repository's .factory/", () => {
  it("validates with no errors and no warnings, and its schemas are this CLI's", async () => {
    const out = await runAsync(["validate", ROOT, "--json"], { cwd: ROOT });
    const report = JSON.parse(out.stdout);
    expect(report.problems).toEqual([]);
    expect(report.ok).toBe(true);
    expect(out.code).toBe(0);

    const schemas = await runAsync(["schemas", ROOT, "--check", "--no-editor"], { cwd: ROOT });
    expect(schemas.stdout + schemas.stderr).not.toMatch(/missing|differs|stale/);
    expect(schemas.code).toBe(0);
  });

  it("compiles dev.issue-to-pr v2: this repository's gates, runner, models and limits", async () => {
    const factory = await compiled();
    const dev = factory.get("dev.issue-to-pr");
    expect(dev?.pin.version).toBe(2);
    expect(dev?.source).toEqual({
      file: ".factory/workflows/dev.issue-to-pr.yaml",
      extends: "dev.issue-to-pr@1",
    });
    const stages = dev?.definition.spec.stages ?? [];
    const implement = stages.find((s) => s.id === "implement");
    expect(implement && "gates" in implement ? implement.gates : undefined).toEqual(AGENT_GATES);
    for (const gate of AGENT_GATES) expect(dev?.gates[gate]).toBeDefined();
    // The policy file adds this repository's protected paths to the template's.
    expect(dev?.gates.protected_paths).toMatchObject({ paths_file: "policy/protected-paths.txt" });
    expect(dev?.gates.lint).toMatchObject({ kind: "command", enforcement: "hard_mandatory" });
    // CI can't be a pre-PR gate here (it runs only on pull requests and main); it is watched
    // after the merge instead.
    expect(implement && "gates" in implement ? implement.gates : []).not.toContain(
      "required_checks",
    );
    expect(dev?.gates.post_merge_ci).toMatchObject({ checks: ["CI passed"] });

    // Every agent stage runs in the agent runner, which carries factory-ci's commands.
    expect(dev?.definition.spec.defaults?.runner).toBe("agent");
    expect(dev?.runners.agent?.environment?.image).toBe("agentrail-agent-runner:software-factory");
    expect(dev?.runners.agent?.verify_commands).toEqual({
      lint: "bun run lint",
      typecheck: "bun run typecheck",
      test: "bun run test && bun run test:bun",
    });
    const models = Object.fromEntries(
      stages.flatMap((s) => (s.kind === "agent" ? [[s.id, s.model]] : [])),
    );
    expect(models).toEqual({
      triage: "anthropic/claude-sonnet-5-5",
      plan: "anthropic/claude-opus-5-5",
      implement: "anthropic/claude-opus-5-5",
    });
    // The limits are the workflow's (they override factory.yaml's); harness and budgets are
    // factory.yaml's.
    expect(dev?.definition.spec.defaults?.limits).toEqual({
      max_cost_usd: 10,
      max_minutes: 45,
      max_gate_retries: 2,
    });
    expect(dev?.factoryDefaults.harness).toBe("claude-code");
    expect(dev?.factoryDefaults.limits).toBeUndefined();

    // Solo approvals, as `factory init` writes them: the owner labels and reviews, the agent and
    // its pusher never approve, and high risk needs one approver.
    const approvals = dev?.definition.spec.approvals ?? {};
    expect(approvals.review?.exclude).toEqual(["agent", "last_pusher"]);
    expect(approvals.review_high).toMatchObject({ count: 1, exclude: ["agent", "last_pusher"] });
    expect(approvals.plan_review?.exclude).toEqual(["agent"]);

    // The three agents: the embedded defaults, then this repository's section.
    expect(Object.keys(dev?.agents ?? {}).sort()).toEqual(["implement", "plan", "triage"]);
    for (const name of DEFAULT_AGENTS) {
      const text = readFileSync(join(FACTORY, "agents", `${name}.md`), "utf8");
      expect(text.startsWith(DEFAULT_AGENT_FILES[name]), `${name}.md starts with the default`).toBe(
        true,
      );
      expect(text).toContain("\n## This repository\n");
    }

    // Issues labelled `factory` start it.
    expect(factory.intake).toContainEqual(
      expect.objectContaining({
        id: "issues",
        type: "github.issue_labeled",
        workflow: "dev.issue-to-pr",
        filter: { repos: ["agentrail-co/software-factory"], label: "factory" },
      }),
    );
    // ...labelled by someone with write access; bots are ignored, and a rejection is answered.
    // `factory up` reads admission from factory.yaml itself, not from the compiled intake.
    const docs = readFactoryDir(FACTORY);
    if (!docs.ok) throw new Error("unreadable");
    const factoryDoc = docs.value.find((d) => d.file === ".factory/factory.yaml")?.data as {
      spec: { intake: { sources: Array<{ id: string; admission?: unknown }> } };
    };
    expect(factoryDoc.spec.intake.sources.find((s) => s.id === "issues")?.admission).toEqual({
      requester_roles: ["write"],
      ignore_bots: true,
      on_rejected: "notify_requester",
    });
  });

  it("keeps the verify-only path as it was: its gates, in factory-ci", async () => {
    const loaded = loadFactoryConfig(FACTORY);
    if (!loaded.ok || !loaded.config) throw new Error("the configuration did not load");
    const plan = await resolveVerifyPlan(loaded.config, "verify.pull-request");
    if (!plan.ok) throw new Error(plan.error);
    expect(plan.plan.gates.map((g) => g.name)).toEqual([
      "protected_paths",
      "diff_limits",
      "secret_scan",
      "typecheck",
      "required_checks",
    ]);
    expect(plan.plan.runner).toBe("factory-ci");
  });

  it("protects what an agent must never change without a person", () => {
    const globs = readFileSync(join(FACTORY, "policy", "protected-paths.txt"), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.startsWith("#"));
    for (const glob of [
      ".github/**",
      ".factory/**",
      "schemas/**",
      "AGENTS.md",
      "CLAUDE.md",
      "LICENSE",
      "NOTICE",
      "THIRD_PARTY.md",
      "apps/web/src/components/ui/**",
      "scripts/ci/**",
      "action/**",
      "packages/contracts/src/envelope.ts",
      "packages/contracts/src/api.ts",
      "packages/*/src/contract.ts",
      "CODEOWNERS",
      "docs/CODEOWNERS",
      "scripts/release/**",
      "bun.lock",
    ])
      expect(globs).toContain(glob);
  });

  it("the real protected_paths gate, with this policy, fails approval and release controls", async () => {
    // The gate as dev.issue-to-pr compiles it, reading the policy file at the base revision.
    const factory = await compiled();
    const workflow = factory.get("dev.issue-to-pr", 2);
    const resolved = workflow?.gates.protected_paths;
    if (!resolved) throw new Error("dev.issue-to-pr@2 has no protected_paths gate");
    const policy = readFileSync(join(FACTORY, "policy", "protected-paths.txt"));
    const evaluator = createProtectedPathsEvaluator();
    const evaluate = (path: string) =>
      evaluator.evaluate({
        gate: {
          name: "protected_paths",
          spec: resolved as unknown as GateSpec,
          definitionDigest: `sha256:${"0".repeat(64)}`,
          timeoutMs: 60_000,
        },
        change: {
          artifactHash: `sha256:${"a".repeat(64)}`,
          repo: { slug: "agentrail-co/software-factory", url: "https://git.example.test/sf.git" },
          base: { ref: "main", sha: "b".repeat(40) },
          head: { ref: "factory/r_1/fix", sha: "c".repeat(40) },
          files: [{ path, status: "modified", added: 1, removed: 0, binary: false }],
          author: { login: "factory-bot[bot]", kind: "bot" },
          labels: [],
        },
        reader: {
          patch: async () => "",
          readFile: async (rev, file) =>
            rev === "base" && file === ".factory/policy/protected-paths.txt"
              ? new Uint8Array(policy)
              : null,
        },
        evidence: {
          put: async (input) => ({
            hash: `sha256:${"d".repeat(64)}`,
            kind: input.kind,
            label: input.label,
            mediaType: input.mediaType,
          }),
        },
        signal: new AbortController().signal,
      });
    for (const path of [
      "bun.lock",
      "CODEOWNERS",
      "docs/CODEOWNERS",
      ".github/CODEOWNERS",
      "scripts/release/build.ts",
      ".factory/policy/protected-paths.txt",
      "packages/workflow/src/contract.ts",
    ]) {
      const outcome = await evaluate(path);
      expect({ path, result: outcome.result }).toEqual({ path, result: "fail" });
    }
    for (const path of ["packages/x/src/y.ts", "docs/quickstart.md"]) {
      const outcome = await evaluate(path);
      expect({ path, result: outcome.result }).toEqual({ path, result: "pass" });
    }
  });

  it("simulates the happy path to merge", async () => {
    const o = await simulate();
    expect(o.workflow).toMatchObject({ name: "dev.issue-to-pr", version: 2 });
    expect(o.status).toBe("succeeded");
    expect(stagePath(o)).toEqual([
      "triage#1",
      "(plan)",
      "(plan_review)",
      "implement#1",
      "open_pr#1",
      "review#1",
      "mark_ready#1",
      "merge#1",
      "verify_live#1",
    ]);
    const gates = o.events.flatMap((e) =>
      e.type === "gate.result_recorded" ? [e.payload.gate] : [],
    );
    expect(gates).toEqual([...AGENT_GATES, "post_merge_ci"]);
    expect(o.replayMatches).toBe(true);
  });

  it("simulates a gate failure that goes back to the agent, then merges", async () => {
    const o = await simulate(
      "gates:\n  - { outcome: failed, gate: tests, fingerprint: vitest-1 }\n  - satisfied\n",
    );
    expect(o.status).toBe("succeeded");
    expect(stagePath(o)).toContain("implement#2");
    expect(stagePath(o)).toContain("merge#1");
    expect(o.events.find((e) => e.type === "stage.retry_scheduled")?.payload).toMatchObject({
      cause: "gate_failed",
      gate: "tests",
    });
  });

  it("simulates a plan approval at medium risk, then merges", async () => {
    const o = await simulate(
      'triage: { risk: medium, class: feature, summary: "Adds a flag." }\napprovals:\n  plan_review: [approve]\n',
    );
    expect(o.status).toBe("succeeded");
    expect(stagePath(o).slice(0, 4)).toEqual([
      "triage#1",
      "plan#1",
      "plan_review#1",
      "implement#1",
    ]);
    expect(stagePath(o)).toContain("merge#1");
    expect(o.actions.map((a) => `${a.kind}:${a.stage}`)).toEqual([
      "approve:plan_review",
      "approve:review",
    ]);
  });
});

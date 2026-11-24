/**
 * Harness isolation matrix runner (P0-04).
 *
 *   bun run.ts                      dry run: build every environment, validate the canary repo,
 *                                   print the exact commands. Starts no agent.
 *   bun run.ts --scenario claude.recipe --json
 *   bun run.ts --live               LIVE: run the commands through the model proxy and compare
 *                                   what loaded with the expectations. Not run in Phase 0.
 *
 * Works on Node 24 (type stripping) and Bun.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  buildScenario,
  type Comparison,
  checkEnvProbe,
  compare,
  type Evidence,
  expectationsFor,
  findClaudeInit,
  formatComparison,
  formatStep,
  leaksKey,
  observe,
  type Plan,
  parseCodexMcpList,
  parseJsonLines,
  parseProbeLog,
  planFor,
  SCENARIOS,
  type Scenario,
  type Step,
  validateFixture,
} from "./src/index.ts";

const USAGE = `Usage: bun run.ts [options]
  --scenario <id>     run one scenario (repeatable). Default: all.
  --harness <name>    claude or codex. Default: both.
  --out <dir>         where to build environments. Default: <tmp>/sf-p0-04-harness-isolation
  --json              print machine-readable output
  --live              run the commands for real (needs SF_ALLOW_LIVE=1, a key in the environment, never in CI)
  --proxy-port <n>    port for the model proxy in live mode. Default 55610 (task range 55600-55699)
  --codex-exec        also run a Codex model turn so hooks can fire (live only)
  --claude-model <m>  default claude-haiku-5-5
  --codex-model <m>   passed to codex exec --model; omit to use Codex's default
`;

const { values } = parseArgs({
  options: {
    scenario: { type: "string", multiple: true },
    harness: { type: "string" },
    out: { type: "string" },
    json: { type: "boolean", default: false },
    live: { type: "boolean", default: false },
    "proxy-port": { type: "string", default: "55610" },
    "codex-exec": { type: "boolean", default: false },
    "claude-model": { type: "string" },
    "codex-model": { type: "string" },
    help: { type: "boolean", default: false },
  },
  strict: true,
});

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

const out = values.out ?? join(tmpdir(), "sf-p0-04-harness-isolation");
const proxyPort = Number(values["proxy-port"]);
const proxyUrl = `http://127.0.0.1:${proxyPort}`;

let scenarios: readonly Scenario[] = SCENARIOS;
if (values.harness) {
  if (values.harness !== "claude" && values.harness !== "codex") {
    console.error(`--harness must be claude or codex\n${USAGE}`);
    process.exit(2);
  }
  scenarios = scenarios.filter((s) => s.harness === values.harness);
}
if (values.scenario?.length) {
  const wanted = new Set(values.scenario);
  scenarios = scenarios.filter((s) => wanted.has(s.id));
  const unknown = [...wanted].filter((id) => !SCENARIOS.some((s) => s.id === id));
  if (unknown.length) {
    console.error(`unknown scenario: ${unknown.join(", ")}`);
    process.exit(2);
  }
}

const fixture = validateFixture();
if (!fixture.ok) {
  console.error("canary fixture is invalid:");
  for (const p of fixture.problems) console.error(`  - ${p}`);
  process.exit(1);
}

const planOptions = {
  proxyUrl,
  parentEnv: process.env,
  codexExec: values["codex-exec"],
  ...(values["claude-model"] ? { claudeModel: values["claude-model"] } : {}),
  ...(values["codex-model"] ? { codexModel: values["codex-model"] } : {}),
};

// ------------------------------------------------------------------- dry run

function dryRun(): void {
  const report: unknown[] = [];
  for (const s of scenarios) {
    const paths = buildScenario(s, out);
    const plan = planFor(s, paths, planOptions);
    const exp = expectationsFor(s);
    const tally = { loaded: 0, absent: 0, either: 0, unobservable: 0, inferred: 0 };
    for (const e of Object.values(exp.canaries)) {
      tally[e.expect] += 1;
      if (e.confidence === "inferred") tally.inferred += 1;
    }
    report.push({
      scenario: s.id,
      title: s.title,
      root: paths.root,
      expectations: tally,
      steps: plan.steps.map((st) => ({
        name: st.name,
        needsModel: st.needsModel,
        command: formatStep(st),
      })),
    });
    if (!values.json) {
      console.log(`\n== ${s.id}: ${s.title}`);
      console.log(
        `   built ${paths.root}\n   expect: ${tally.loaded} loaded, ${tally.absent} absent, ${tally.either} either, ${tally.unobservable} unobservable (${tally.inferred} inferred)`,
      );
      for (const st of plan.steps) {
        console.log(
          `   step ${st.name}${st.needsModel ? " [needs the model]" : ""}: ${st.purpose}`,
        );
        console.log(`   $ ${formatStep(st)}`);
      }
    }
  }
  if (values.json) {
    console.log(JSON.stringify({ mode: "dry-run", fixture, scenarios: report }, null, 2));
  } else {
    console.log(
      `\nDry run: fixture ok (${fixture.files} files, ${fixture.warnings.length} warnings), ${scenarios.length} scenarios built, no agent started.`,
    );
    for (const w of fixture.warnings) console.log(`  warning: ${w}`);
  }
}

// ---------------------------------------------------------------------- live

interface StepResult {
  step: Step;
  stdout: string;
  stderr: string;
  status: number | null;
}

/**
 * Async on purpose: the model proxy runs in this process, and a blocking spawn would stop it
 * answering the harness it just started.
 */
function runStep(step: Step, evidenceDir: string): Promise<StepResult> {
  return new Promise((resolve) => {
    const child = spawn(step.cmd, step.args, {
      cwd: step.cwd,
      env: step.env, // replaces the runner's environment completely
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString();
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString();
    });
    const done = (status: number | null, extra = ""): void => {
      clearTimeout(timer);
      writeFileSync(join(evidenceDir, `${step.name}.stdout`), stdout);
      writeFileSync(join(evidenceDir, `${step.name}.stderr`), stderr + extra);
      resolve({ step, stdout, stderr: stderr + extra, status });
    };
    child.on("error", (err) => done(null, `spawn error: ${err.message}\n`));
    child.on("close", (status) => done(status));
  });
}

async function live(): Promise<number> {
  if (process.env.CI) {
    console.error("refusing to run --live in CI: it calls a model");
    return 2;
  }
  if (process.env.SF_ALLOW_LIVE !== "1") {
    console.error("--live calls a model through the proxy. Set SF_ALLOW_LIVE=1 to confirm.");
    return 2;
  }
  const { RunRegistry, createModelProxy, serveProxy, upstreamsFromEnv } = await import(
    "@agentrail/model-proxy"
  );
  const upstreams = upstreamsFromEnv(process.env);
  const realKeys = [process.env.ANTHROPIC_API_KEY, process.env.OPENAI_API_KEY].filter(
    (k): k is string => !!k,
  );
  if (realKeys.length === 0) {
    console.error(
      "no ANTHROPIC_API_KEY or OPENAI_API_KEY in the runner's environment (the proxy reads them)",
    );
    return 2;
  }

  const registry = new RunRegistry();
  const proxy = await serveProxy(
    createModelProxy({
      upstreams,
      registry,
      onUsage: (r) =>
        console.log(
          `   proxy: ${r.provider} ${r.model} ${r.status} ${r.outcome} tokens=${r.usage.inputTokens + r.usage.outputTokens + r.usage.cacheTokens}`,
        ),
    }),
    { port: proxyPort },
  );

  const results: Comparison[] = [];
  const extraProblems: string[] = [];
  try {
    for (const s of scenarios) {
      const paths = buildScenario(s, out);
      const token = await registry.issue({
        runId: s.id,
        providers: [s.harness === "claude" ? "anthropic" : "openai"],
        models: s.harness === "claude" ? ["claude-haiku-*"] : [values["codex-model"] ?? "gpt-*"],
        budget: { maxTokens: 60_000, maxRequests: 4 },
        expiresAt: Date.now() + 10 * 60_000,
      });
      const plan: Plan = planFor(s, paths, { ...planOptions, token });
      console.log(`\n== ${s.id}: ${s.title}`);
      const evidence: Evidence = {};
      let allText = "";
      for (const step of plan.steps) {
        console.log(`   running ${step.name}`);
        const r = await runStep(step, paths.evidence);
        allText += `${r.stdout}\n${r.stderr}\n`;
        if (r.status !== 0) extraProblems.push(`${s.id}/${step.name}: exit status ${r.status}`);
        if (step.evidence === "claude-stream") {
          const init = findClaudeInit(parseJsonLines(r.stdout));
          if (init) evidence.claudeInit = init;
          else extraProblems.push(`${s.id}: no system/init event in the stream`);
        } else if (step.evidence === "codex-mcp-json") {
          evidence.codexMcpNames = parseCodexMcpList(r.stdout);
        } else if (step.evidence === "codex-prompt-input") {
          evidence.codexPromptInput = r.stdout;
        }
      }
      const probeText = readFileSync(paths.probeLog, "utf8");
      allText += probeText;
      if (s.harness === "claude" || plan.steps.some((st) => st.evidence === "codex-exec")) {
        evidence.probeLines = parseProbeLog(probeText);
      }
      if (s.harness === "claude" && !s.bare) {
        for (const issue of checkEnvProbe(evidence.probeLines ?? []))
          extraProblems.push(`${s.id}: ${issue}`);
      }
      if (leaksKey(allText, realKeys))
        extraProblems.push(`${s.id}: a real key appeared in harness output`);

      const cmp = compare(expectationsFor(s), observe(evidence));
      results.push(cmp);
      console.log(formatComparison(cmp));
    }
  } finally {
    await proxy.close();
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} scenarios passed`);
  for (const p of extraProblems) console.log(`PROBLEM ${p}`);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "live-report.json"), JSON.stringify({ results, extraProblems }, null, 2));
  return failed.length === 0 && extraProblems.length === 0 ? 0 : 1;
}

if (values.live) {
  process.exit(await live());
} else {
  dryRun();
}

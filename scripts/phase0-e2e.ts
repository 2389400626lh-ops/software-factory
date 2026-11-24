/**
 * `bun run phase0:e2e`: the Phase 0 exit check (docs/phase-0/plan.md, "End-to-end check").
 *
 * Run it on a clean checkout, with Docker running and Node 24 active
 * (`source ~/.nvm/nvm.sh && nvm use`). It takes several minutes: it starts Postgres, reruns
 * every spike's reproduction script, and tears everything down again.
 *
 *   1. Lint, typecheck and everything else `bun run ci` runs.
 *   2. Unit and property tests under Vitest on Node 24 and under `bun test` (inside `ci`).
 *   3. Store tests on SQLite and Postgres (the store-postgres hook, with a real Postgres).
 *   4. The compiled `factory` binary accepts every example and rejects every invalid fixture
 *      with the expected pointer and keyword (the factory-binary hook).
 *   5. Replay equality: seeded random command streams give identical projections on SQLite and
 *      Postgres, and when replayed (the core property suite, with Postgres).
 *   6. Every spike's reproduction script reruns. Anything that needs a key or a live agent run
 *      reports "skipped", never "passed".
 *   7. Every ADR exists, ends in a go/no-go, and lists what it could not verify.
 *
 * Every step runs even if an earlier one fails. Logs go to .phase0-e2e/ (git-ignored).
 * The exit code is 1 if any step failed.
 *
 *   bun run phase0:e2e                 # everything
 *   bun run phase0:e2e --only adrs,cel # a subset, by step id
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOGS = join(ROOT, ".phase0-e2e");
const ARR_EVIDENCE = join(LOGS, "arr-evidence");
const PG_URL = "postgres://postgres:test-token-p0-02@127.0.0.1:55432/factory_test";

type Outcome = "pass" | "fail" | "skip";
type Result = { outcome: Outcome; note?: string };
type Step = {
  id: string;
  /** Which exit-check items (1–7) this step covers. */
  covers: string;
  name: string;
  run: () => Result;
};

function sh(id: string, argv: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const started = Date.now();
  const r = spawnSync(argv[0] as string, argv.slice(1), {
    cwd: opts.cwd ?? ROOT,
    env: { ...process.env, ...opts.env },
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const log = `$ ${argv.join(" ")}\n${r.stdout ?? ""}${r.stderr ?? ""}`;
  writeFileSync(join(LOGS, `${id}.log`), log);
  return { status: r.status, out: log, seconds: (Date.now() - started) / 1000 };
}

function cmdStep(
  id: string,
  covers: string,
  name: string,
  argv: string[],
  opts: { cwd?: string; env?: Record<string, string>; expect?: RegExp; before?: () => void } = {},
): Step {
  return {
    id,
    covers,
    name,
    run() {
      opts.before?.();
      const r = sh(id, argv, opts);
      if (r.status !== 0)
        return { outcome: "fail", note: `exit ${r.status}, see .phase0-e2e/${id}.log` };
      if (opts.expect && !opts.expect.test(r.out))
        return { outcome: "fail", note: `expected output ${opts.expect} not found` };
      return { outcome: "pass", note: `${r.seconds.toFixed(0)}s` };
    },
  };
}

function checkAdrs(): Result {
  const dir = join(ROOT, "docs", "decisions");
  const problems: string[] = [];
  for (let n = 1; n <= 9; n++) {
    const prefix = `000${n}-`;
    const file = readdirSync(dir).find((f) => f.startsWith(prefix) && f.endsWith(".md"));
    if (!file) {
      problems.push(`ADR-000${n} missing`);
      continue;
    }
    const text = readFileSync(join(dir, file), "utf8");
    const decision = /^## Decision\s*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text)?.[1] ?? "";
    if (!/\b(GO|NO-GO)\b/.test(decision))
      problems.push(`${file}: no GO / NO-GO under "## Decision"`);
    const notVerified =
      /^## Not verified\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(text)?.[1] ?? "";
    if (notVerified.trim().length < 20)
      problems.push(`${file}: "## Not verified" is missing or empty`);
  }
  writeFileSync(
    join(LOGS, "adrs.log"),
    problems.length ? problems.join("\n") : "all 9 ADRs complete\n",
  );
  return problems.length
    ? { outcome: "fail", note: problems.join("; ") }
    : { outcome: "pass", note: "9 of 9 complete" };
}

const pg = (action: "start" | "stop") => ["bash", "packages/store/scripts/postgres.sh", action];

const STEPS: Step[] = [
  cmdStep("postgres-up", "3,5", "start Postgres (sf-p0-02-pg)", pg("start")),
  cmdStep("ci", "1,2,3,4", "bun run ci (with Postgres)", ["bun", "run", "ci"], {
    env: { SF_TEST_POSTGRES_URL: PG_URL },
    expect: /ci: all steps passed/,
  }),
  cmdStep(
    "replay",
    "5",
    "replay equality across SQLite and Postgres",
    ["bunx", "vitest", "run", "packages/core/test/engine.test.ts", "-t", "random command streams"],
    { env: { SF_TEST_POSTGRES_URL: PG_URL }, expect: /Tests\s+\d+ passed/ },
  ),
  cmdStep("validate-examples", "4", "factory validate examples (source)", [
    "bun",
    "packages/cli/src/bin.ts",
    "validate",
    "examples",
  ]),
  cmdStep("postgres-down", "3,5", "stop Postgres", pg("stop")),
  cmdStep("spike-runtime", "6", "P0-09 runtime: compiled binaries + Node 24", [
    "bash",
    "spikes/runtime/scripts/spike.sh",
  ]),
  cmdStep(
    "spike-cel",
    "6",
    "P0-10 CEL: conformance across candidates",
    ["bash", "spikes/cel/run.sh"],
    {
      expect: /Measured \d+ cases/,
    },
  ),
  cmdStep("spike-harness-driver", "6", "P0-03 harness driver: fixture replays", ["bun", "run.ts"], {
    cwd: join(ROOT, "spikes", "harness-driver"),
    expect: /20\/20 pass/,
  }),
  cmdStep(
    "live-checks",
    "6",
    "P0-03 live checks report skipped (no live agent runs)",
    ["bun", "live-check.ts"],
    { cwd: join(ROOT, "spikes", "harness-driver"), expect: /skipped/ },
  ),
  cmdStep(
    "spike-harness-isolation",
    "6",
    "P0-04 harness isolation: dry run",
    ["bun", "spikes/harness-isolation/run.ts"],
    { expect: /Dry run: fixture ok/ },
  ),
  cmdStep("spike-sandbox", "6", "P0-06/P0-17 sandboxes: Docker + SSH conformance, harness inside", [
    "bash",
    "packages/sandbox/fixtures/check.sh",
  ]),
  cmdStep("spike-net", "6", "P0-07 factory-net: tailnet demo", ["bash", "spikes/net/run.sh"]),
  cmdStep("spike-gateway", "6", "P0-08 gateway + broker: e2e and mutations", [
    "bash",
    "spikes/gateway/run.sh",
    "--mutations",
  ]),
  cmdStep(
    "spike-arr",
    "6",
    "P0-05 ARR: self-host, strict pulls, tamper",
    ["bash", "spikes/arr/run.sh", ARR_EVIDENCE],
    // run.sh refuses an output directory that already exists, so clear the last run's evidence.
    { before: () => rmSync(ARR_EVIDENCE, { recursive: true, force: true }) },
  ),
  { id: "adrs", covers: "7", name: "ADRs complete (go/no-go, not verified)", run: checkAdrs },
];

mkdirSync(LOGS, { recursive: true });
const onlyArg = process.argv.indexOf("--only");
const only = onlyArg > 0 ? new Set((process.argv[onlyArg + 1] ?? "").split(",")) : undefined;
const results: { step: Step; result: Result }[] = [];
for (const step of STEPS) {
  if (only && !only.has(step.id)) continue;
  process.stdout.write(`=== ${step.name} ... `);
  const result = step.run();
  process.stdout.write(`${result.outcome}${result.note ? ` (${result.note})` : ""}\n`);
  results.push({ step, result });
}

console.log("\n=== Phase 0 exit check ===");
for (const { step, result } of results) {
  console.log(
    `${result.outcome.padEnd(4)}  [${step.covers}] ${step.name}${result.note ? `  (${result.note})` : ""}`,
  );
}
const failed = results.filter((r) => r.result.outcome === "fail").length;
console.log(failed ? `\nphase0:e2e: ${failed} step(s) failed` : "\nphase0:e2e: all steps passed");
process.exit(failed ? 1 : 0);

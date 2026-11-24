/**
 * P0-03 spike reproduction: drives the thin exec driver against the fake
 * harness as real child processes, under whichever runtime runs this file.
 *
 *   bun run.ts      # Bun
 *   node run.ts     # Node 24 (type stripping)
 *
 * 1. Replays every fixture turn in fixtures/manifest.json end to end and
 *    checks the status, final text, error code and event invariants.
 * 2. Measures interrupt latency with the driver's default timing (1 s between
 *    signals), for a harness that honours SIGINT and one that ignores signals.
 * 3. Measures per-turn overhead (spawn to result) for the simple fixture.
 *
 * Writes results/<runtime>.json and prints a summary. Makes no live agent
 * runs and needs no keys.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_CODE_EXEC_CAPABILITIES,
  CODEX_EXEC_CAPABILITIES,
  capabilityMatrixMarkdown,
  claudeCodeProtocol,
  codexProtocol,
  createExecDriver,
  createLocalProcessRunner,
  DEFAULT_PERMISSION_POLICY,
  type ExecProtocol,
  type HarnessEvent,
  type SessionSpec,
} from "@agentrail/harness";
import {
  checkEventInvariants,
  FAKE_HARNESS_PATH,
  loadManifest,
  runOneTurn,
} from "@agentrail/harness/testkit/support";

const runtime =
  typeof (globalThis as { Bun?: unknown }).Bun === "undefined"
    ? `node-${process.version}`
    : `bun-${process.versions.bun}`;
const dir = mkdtempSync(join(tmpdir(), "sf-p0-03-spike-"));

const protocolFor = (harness: string): ExecProtocol =>
  harness === "codex" ? codexProtocol() : claudeCodeProtocol();

function driverFor(harness: string, scenario: string, knobs: Record<string, string> = {}) {
  return createExecDriver({
    protocol: protocolFor(harness),
    runner: createLocalProcessRunner(),
    command: { path: process.execPath, prefixArgs: [FAKE_HARNESS_PATH] },
    extraEnv: { FAKE_HARNESS_SCENARIO: scenario, ...knobs },
  });
}

const spec: SessionSpec = {
  runId: "r_spike",
  stageId: "implement",
  cwd: dir,
  env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
  permissions: DEFAULT_PERMISSION_POLICY,
  modelProxy: { baseUrl: "http://127.0.0.1:55500/model-proxy" },
};

function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? Number.NaN;
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? Number.NaN };
}

// 1. Every fixture, end to end through a real process.
const replays: Record<string, unknown>[] = [];
let failures = 0;
for (const scenario of loadManifest().scenarios) {
  const driver = driverFor(scenario.harness, scenario.name);
  const started = await driver.start(spec);
  if (!started.ok) throw new Error(started.error.message);
  const all: HarnessEvent[] = [];
  for (const [i, turn] of scenario.turns.entries()) {
    const { events, result } = await runOneTurn(started.value, turn.prompt);
    all.push(...events);
    const problems = checkEventInvariants(all);
    const pass =
      result.status === turn.expect.status &&
      (turn.expect.result === undefined || result.result === turn.expect.result) &&
      (turn.expect.error === undefined || result.error?.code === turn.expect.error) &&
      problems.length === 0;
    if (!pass) failures += 1;
    replays.push({
      fixture: scenario.name,
      turn: i + 1,
      provenance: scenario.provenance,
      pass,
      status: result.status,
      error: result.error?.code ?? null,
      events: events.length,
      ms: result.durationMs,
      problems,
    });
  }
  await started.value.close();
}

// 2. Interrupt latency, default timing (signalGraceMs 1000).
async function interruptLatency(
  harness: string,
  fixture: string,
  hangAfter: string,
  ignore: boolean,
  n: number,
) {
  const knobs: Record<string, string> = { FAKE_HARNESS_HANG_AFTER: hangAfter };
  if (ignore) knobs.FAKE_HARNESS_IGNORE_SIGNALS = "1";
  const driver = driverFor(harness, fixture, knobs);
  const prompt = loadManifest().scenarios.find((s) => s.name === fixture)?.turns[0]?.prompt ?? "";
  const samples: number[] = [];
  const statuses = new Set<string>();
  for (let i = 0; i < n; i++) {
    const started = await driver.start(spec);
    if (!started.ok) throw new Error(started.error.message);
    const run = started.value.sendTurn({ prompt });
    if (!run.ok) throw new Error(run.error.message);
    const iterator = run.value.events[Symbol.asyncIterator]();
    for (;;) {
      const next = await iterator.next();
      if (next.done || next.value.type === "session.started") break;
    }
    const t0 = performance.now();
    await started.value.interrupt();
    samples.push(Math.round(performance.now() - t0));
    statuses.add((await run.value.result).status);
  }
  return { harness, ignoresSignals: ignore, statuses: [...statuses].join(","), ...stats(samples) };
}

const interrupts = [
  await interruptLatency("claude-code", "claude/simple", "3", false, 20),
  await interruptLatency("codex", "codex/tools", "4", false, 20),
  await interruptLatency("claude-code", "claude/simple", "3", true, 5),
  await interruptLatency("codex", "codex/tools", "4", true, 5),
];

// 3. Per-turn overhead for the smallest fixture.
async function overhead(harness: string, fixture: string, n: number) {
  const driver = driverFor(harness, fixture);
  const prompt = loadManifest().scenarios.find((s) => s.name === fixture)?.turns[0]?.prompt ?? "";
  const samples: number[] = [];
  for (let i = 0; i < n; i++) {
    const started = await driver.start(spec);
    if (!started.ok) throw new Error(started.error.message);
    const t0 = performance.now();
    await runOneTurn(started.value, prompt);
    samples.push(Math.round(performance.now() - t0));
  }
  return { harness, ...stats(samples) };
}
const overheads = [
  await overhead("claude-code", "claude/simple", 20),
  await overhead("codex", "codex/simple", 20),
];

rmSync(dir, { recursive: true, force: true });

const results = {
  runtime,
  platform: `${process.platform}-${process.arch}`,
  date: new Date().toISOString(),
  replays: { total: replays.length, failures, rows: replays },
  interruptLatencyMs: interrupts,
  turnOverheadMs: overheads,
};
writeFileSync(
  new URL(`./results/${runtime.split("-")[0]}.json`, import.meta.url),
  `${JSON.stringify(results, null, 2)}\n`,
);

console.log(`P0-03 harness driver spike on ${runtime} (${results.platform})`);
console.log(
  `fixture replays through real processes: ${replays.length - failures}/${replays.length} pass`,
);
for (const r of replays) if (!r.pass) console.log("  FAIL", JSON.stringify(r));
console.log("interrupt → turn.completed (ms, default 1 s signal grace):");
for (const i of interrupts) {
  console.log(
    `  ${i.harness.padEnd(12)} ignores signals: ${String(i.ignoresSignals).padEnd(5)} n=${i.n} p50=${i.p50} p95=${i.p95} max=${i.max} status=${i.statuses}`,
  );
}
console.log("turn overhead, spawn to result, fake harness (ms):");
for (const o of overheads)
  console.log(`  ${o.harness.padEnd(12)} n=${o.n} p50=${o.p50} p95=${o.p95} max=${o.max}`);
console.log("\ncapability matrix:\n");
console.log(capabilityMatrixMarkdown([CLAUDE_CODE_EXEC_CAPABILITIES, CODEX_EXEC_CAPABILITIES]));
if (failures > 0) process.exit(1);

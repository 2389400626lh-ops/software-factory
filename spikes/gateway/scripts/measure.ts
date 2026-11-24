/**
 * Measures what the security path costs: every tools/call through the gateway
 * pays for JWT validation, a CEL decision and one token exchange at the broker
 * (the gateway-side token cache is off, so that ending a run is immediate).
 */
import { HOST } from "../src/config.ts";
import { loadCoordinatorKey, startRun } from "../src/coordinator.ts";
import { callTool, openSession, toolText } from "../test/support.ts";

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
}

function summarize(label: string, samples: number[]): void {
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  console.log(
    `${label.padEnd(44)} n=${samples.length}  mean=${mean.toFixed(1)}ms  p50=${percentile(sorted, 50).toFixed(1)}ms  p95=${percentile(sorted, 95).toFixed(1)}ms  max=${(sorted.at(-1) ?? 0).toFixed(1)}ms`,
  );
}

const key = await loadCoordinatorKey();
const run = await startRun(key, { profile: "triage-readonly" });
const session = await openSession(run.token);
for (let warm = 0; warm < 20; warm++)
  await callTool(run.token, session, "tracker_read_issue", { id: "w" });

const viaGateway: number[] = [];
for (let index = 0; index < 300; index++) {
  const started = performance.now();
  const reply = await callTool(run.token, session, "tracker_read_issue", { id: String(index) });
  viaGateway.push(performance.now() - started);
  if (toolText(reply) === undefined) throw new Error(`call ${index} failed: ${reply.text}`);
}

// Baseline: the same HTTP round trip to the mock upstream with no valid token,
// which it rejects after one signature check. It shows the cost of the hop itself.
const baseline: number[] = [];
for (let index = 0; index < 300; index++) {
  const started = performance.now();
  await fetch(`${HOST.tracker}/healthz`).then((response) => response.text());
  baseline.push(performance.now() - started);
}

const refusedCalls: number[] = [];
for (let index = 0; index < 300; index++) {
  const started = performance.now();
  await callTool(run.token, session, "tracker_delete_repo", { repo: "x" });
  refusedCalls.push(performance.now() - started);
}

summarize("tools/call via gateway (exchange per call)", viaGateway);
summarize("refused tools/call (CEL deny, no upstream)", refusedCalls);
summarize("baseline: one HTTP round trip to a container", baseline);

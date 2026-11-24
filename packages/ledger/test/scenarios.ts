/** Random but well-formed runs, for property tests. Not a test file. */

import type { EventEnvelope } from "@agentrail/contracts";
import fc from "fast-check";
import {
  agentStage,
  applyEffect,
  approval,
  gatePass,
  hash,
  makeLog,
  resolve,
  startRun,
  status,
} from "./support.ts";

/** A random but well-formed run: what happens to it, step by step. */
export const runScript = fc.record({
  labels: fc.subarray(["bug", "docs", "kind:perf", "dependencies", "factory"]),
  class: fc.constantFrom(undefined, "bugfix", "deps"),
  reclassify: fc.constantFrom(undefined, "docs"),
  bot: fc.boolean(),
  agent: fc.option(fc.constantFrom(0.1, 0.25, 1.3), { nil: undefined }),
  passes: fc.array(
    fc.record({
      artifact: fc.integer({ min: 1, max: 4 }),
      ok: fc.boolean(),
      fingerprint: fc.constantFrom("tests:a", "tests:b", "lint:x"),
      flaky: fc.boolean(),
    }),
    { maxLength: 4 },
  ),
  carryOver: fc.boolean(),
  approval: fc.constantFrom("none", "approve", "reject", "edit", "auto"),
  applied: fc.boolean(),
  end: fc.constantFrom("open", "succeeded", "failed", "canceled", "rejected", "merged", "closed"),
  reverted: fc.boolean(),
});
export type RunScript = typeof runScript extends fc.Arbitrary<infer T> ? T : never;

/** The events of one run, split by stream. Each run writes from its own node. */
export function buildRun(index: number, script: RunScript): EventEnvelope[][] {
  const run = `r_${index}x`;
  const log = makeLog(`n${index}`, Date.parse("2026-11-02T09:00:00.000Z") + index * 60_000);
  const { runStream, workItem } = startRun(log.emit, {
    run,
    labels: script.labels,
    ...(script.class === undefined ? {} : { class: script.class }),
    requester: script.bot ? { kind: "bot", id: "dependabot[bot]" } : { kind: "user", id: "dana" },
  });
  if (script.reclassify) {
    log.emit("work_item.classified", `work_item:${workItem}`, {
      workItemId: workItem,
      class: script.reclassify,
    });
  }
  if (script.agent !== undefined) {
    agentStage(log.emit, runStream, run, { usd: script.agent, activeMs: 1000 });
  }
  script.passes.forEach((pass, i) => {
    gatePass(log.emit, runStream, run, {
      pass: `p${i}`,
      artifact: hash(pass.artifact),
      trigger: script.agent === undefined ? "verify_only" : "submit",
      gates: [
        pass.ok
          ? { gate: "tests", result: "pass", flaky: pass.flaky, tests: ["t.test.ts"] }
          : { gate: "tests", result: "fail", fingerprint: pass.fingerprint },
      ],
      outcome: pass.ok ? "satisfied" : "failed",
    });
  });
  if (script.carryOver) {
    log.emit("approval.carried_over", runStream, {
      runId: run,
      approvalId: "ap_1",
      from: { name: "change", hash: hash(1) },
      to: { name: "change", hash: hash(2) },
      patchId: "abcdef0123456789abcdef0123456789abcdef01",
    });
  }
  if (script.approval !== "none") {
    approval(log.emit, runStream, run, hash(1), script.approval, { edited: hash(3) });
  }
  if (script.applied) {
    applyEffect(log.emit, runStream, run, hash(2));
  }
  if (script.end === "merged" || script.end === "closed") {
    resolve(log.emit, runStream, run, script.end, { artifact: hash(2) });
  } else if (script.end !== "open") {
    status(log.emit, runStream, run, "running", script.end);
  }
  if (script.reverted) {
    log.emit("change.reverted", runStream, { runId: run, detectedBy: "revert_watch" });
  }
  const byStream = new Map<string, EventEnvelope[]>();
  for (const event of log.events) {
    byStream.set(event.stream, [...(byStream.get(event.stream) ?? []), event]);
  }
  return [...byStream.values()];
}

/** Merges streams by a schedule of picks, keeping each stream's own order. */
export function interleave(streams: EventEnvelope[][], picks: readonly number[]): EventEnvelope[] {
  const queues = streams.map((s) => [...s]);
  const out: EventEnvelope[] = [];
  let i = 0;
  while (queues.some((q) => q.length > 0)) {
    const open = queues.filter((q) => q.length > 0);
    const queue = open[
      (picks[i++ % Math.max(1, picks.length)] ?? 0) % open.length
    ] as EventEnvelope[];
    out.push(queue.shift() as EventEnvelope);
  }
  return out;
}

export const scenario = fc.record({
  runs: fc.array(runScript, { minLength: 1, maxLength: 5 }),
  picks: fc.array(fc.nat(), { minLength: 1, maxLength: 60 }),
});

export const streamsOf = (runs: readonly RunScript[]) => runs.flatMap((s, i) => buildRun(i, s));

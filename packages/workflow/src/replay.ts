/**
 * Replay: fold a log from scratch and compare with the stored projections.
 *
 * `replayStore` asks the core engine to refold the store's whole history in one consistent
 * transaction (no I/O through the domain, queues and leases untouched) and reports which run rows
 * differ. `foldLog` is the same fold over a list of events with no store at all, for a log exported
 * as JSONL (`factory replay`, Wave 7).
 */
import { isDeepStrictEqual } from "node:util";
import type { EventEnvelope } from "@agentrail/contracts";
import type { WorkflowEngine } from "./engine.ts";
import { foldRun, type RunView } from "./state.ts";

export type ReplayReport = {
  matches: boolean;
  /** Runs whose replayed row differs from the stored one. */
  differing: string[];
  runs: number;
};

export async function replayStore(engine: WorkflowEngine): Promise<ReplayReport> {
  const { rebuilt, matches } = await engine.core.replay();
  const rows = (rebuilt.run ?? {}) as Record<string, RunView | null>;
  const differing: string[] = [];
  for (const [stream, row] of Object.entries(rows)) {
    const live = (await engine.core.projections(stream)).run;
    if (!isDeepStrictEqual(live, row)) differing.push(stream.slice(4));
  }
  return { matches, differing, runs: Object.keys(rows).length };
}

/** Folds events, in order, into one row per run stream. */
export function foldLog(events: readonly EventEnvelope[]): Map<string, RunView> {
  const rows = new Map<string, RunView | null>();
  for (const e of events) {
    if (!e.stream.startsWith("run:")) continue;
    rows.set(e.stream, foldRun(rows.get(e.stream) ?? null, e));
  }
  const out = new Map<string, RunView>();
  for (const [stream, row] of rows) if (row) out.set(stream.slice(4), row);
  return out;
}

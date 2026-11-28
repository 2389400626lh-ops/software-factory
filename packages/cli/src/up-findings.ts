/**
 * The weekly findings report on the coordinator's timer (Phase 2, P2-44; architecture plan §5.12,
 * step 1 "Mine"). Once a week, after the week ends, it mines the ledger for the last whole week
 * (`mineFindings`), stores the report as Markdown and as JSON blobs, and records one
 * `findings.reported` in the stream `findings`.
 *
 * One window is one report. The report's id comes from its window, the event's key comes from the
 * id, and a window already recorded in the log (by this process or an earlier one) is found, not
 * recorded again. So a restart, a second start in the same week, or a retried schedule records
 * one report. A failed write is retried by the next tick, which is the same window.
 *
 * `wireFindings` is wired by the lead from `up-agents.ts`: start it once the coordinator's store
 * is open and its listeners are up, and close it before the store is released.
 */

import type { EventId } from "@agentrail/contracts";
import {
  completedWeek,
  type FindingsThresholdsInput,
  type FindingsWindow,
  findingsReportId,
  mineFindings,
  renderFindingsJson,
  renderFindingsMarkdown,
} from "@agentrail/ledger";
import type { CoreSource } from "@agentrail/server";
import type { BlobStore } from "@agentrail/workflow";

/** How often the timer checks whether a week has ended. An hour after the week, at the latest. */
export const FINDINGS_INTERVAL_MS = 3_600_000;

/** What the schedule reads and writes: the coordinator's source of the same store. */
export type FindingsSource = Pick<CoreSource, "append" | "events" | "ledger">;

export type FindingsOptions = {
  source: FindingsSource;
  /** The blobs the report is stored in (the evidence directory, as the coordinator's `blobs`). */
  blobs: BlobStore;
  /** Called with a sentence when a week's report could not be recorded (the schedule retries). */
  onWarning: (message: string) => void;
  /** The clock (ms since the epoch). Default: Date.now. */
  now?: () => number;
  /** The timer's period. Default: FINDINGS_INTERVAL_MS. */
  intervalMs?: number;
  /** Thresholds for `mineFindings`. Default: the ledger's defaults. */
  thresholds?: FindingsThresholdsInput;
};

/** What one tick did for the week it looked at. */
export type FindingsTick =
  | { status: "recorded"; reportId: string; window: FindingsWindow }
  /** This window already has its report (recorded now or earlier). */
  | { status: "reported"; reportId: string; window: FindingsWindow }
  | { status: "failed"; reportId: string; window: FindingsWindow; error: string }
  /** `close` has run. */
  | { status: "stopped" };

export type FindingsSchedule = {
  /** Starts the timer, and ticks now. Resolves with the first tick. */
  start(): Promise<FindingsTick>;
  /** Looks at the last whole week, and records its report unless it is recorded already. */
  tick(): Promise<FindingsTick>;
  /** Stops the timer, and waits for a tick in progress. */
  close(): Promise<void>;
};

const noop = () => {};

export function wireFindings(options: FindingsOptions): FindingsSchedule {
  const { source, blobs, onWarning } = options;
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? FINDINGS_INTERVAL_MS;
  /** Report ids this process has seen recorded: the log is read once per window, not per tick. */
  const seen = new Set<string>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  // Ticks run one at a time, so two ticks in one window never both record.
  let chain: Promise<unknown> = Promise.resolve();

  /** Whether the log already holds the report for `reportId`. */
  async function recorded(reportId: string): Promise<boolean> {
    let after: EventId | undefined;
    for (;;) {
      const page = await source.events({ limit: 1000, ...(after === undefined ? {} : { after }) });
      if (!page.ok) throw new Error(`reading the event log: ${page.error}`);
      for (const event of page.events) {
        if (event.type === "findings.reported" && event.payload.reportId === reportId) return true;
      }
      if (page.events.length < 1000) return false;
      after = page.events[page.events.length - 1]?.id;
    }
  }

  async function record(window: FindingsWindow, reportId: string): Promise<void> {
    const entries = await source.ledger({ from: window.from, to: window.to });
    const report = mineFindings(entries, window, options.thresholds);
    const markdown = await blobs.put(renderFindingsMarkdown(report), "text/markdown");
    const json = await blobs.put(renderFindingsJson(report), "application/json");
    await source.append([
      {
        type: "findings.reported",
        typeVersion: 1,
        payload: {
          reportId,
          window: { from: window.from, to: window.to },
          markdown,
          json,
          findings: report.findings.length,
        },
        stream: "findings",
        actor: { kind: "system", component: "scheduler" },
        at: now(),
        // The key makes a repeated append of the same report a no-op in the store.
        key: `findings:${reportId}`,
      },
    ]);
  }

  async function once(): Promise<FindingsTick> {
    if (closed) return { status: "stopped" };
    const window = completedWeek(now());
    const reportId = findingsReportId(window);
    if (seen.has(reportId)) return { status: "reported", reportId, window };
    try {
      if (await recorded(reportId)) {
        seen.add(reportId);
        return { status: "reported", reportId, window };
      }
      await record(window, reportId);
      seen.add(reportId);
      return { status: "recorded", reportId, window };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      onWarning(`Could not record the findings report ${reportId}: ${message}`);
      return { status: "failed", reportId, window, error: message };
    }
  }

  function tick(): Promise<FindingsTick> {
    const next = chain.then(once);
    chain = next.then(noop, noop);
    return next;
  }

  return {
    start() {
      if (timer === undefined && !closed) {
        timer = setInterval(() => void tick(), intervalMs);
        timer.unref();
      }
      return tick();
    },
    tick,
    async close() {
      closed = true;
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      await chain;
    },
  };
}

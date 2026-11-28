/**
 * The weekly findings report on the coordinator's timer (Phase 2, P2-44; architecture plan §5.12,
 * step 1 "Mine"). Once a week, after the week ends, it mines the ledger for the last whole week
 * (`mineFindings`), stores the report as Markdown and JSON blobs, and records one
 * `findings.reported` in the stream `findings`.
 *
 * One window is one report, and the store keeps it to one. The event's key comes from the report
 * id, which comes from the window. The store answers a repeated append with the same key and the
 * same content with the earlier event, and records nothing. A repeated append with other content
 * (the ledger changed since the report was mined) is refused with `key-conflict`: the window has
 * its report, so that is not a failure either. So a restart, a second start in the same week, or a
 * retried schedule records one report, and costs one mining pass per process, with no log scan.
 * A failed write is a warning, and the next tick retries the same window.
 *
 * `wireFindings` is wired by the lead from `up-agents.ts`: start it once the coordinator's store
 * is open and its listeners are up, and close it before the store is released.
 */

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
export type FindingsSource = Pick<CoreSource, "append" | "ledger">;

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
  /** The window has its report: recorded now, or by an earlier run. */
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

/**
 * Was this the store refusing the findings append itself, under its own key, because the window
 * already has a report with other content? `coreSource.append` reports a refused command as
 * `append <key>: <error>`, and has no structured error, so this matches that whole message for
 * this key exactly. Any other error, including one from mining or storing a blob whose message
 * merely ends the same way, is a failure, and the next tick retries.
 */
const isOwnKeyConflict = (error: unknown, key: string): boolean =>
  error instanceof Error && error.message === `append ${key}: key-conflict`;

export function wireFindings(options: FindingsOptions): FindingsSchedule {
  const { source, blobs, onWarning } = options;
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? FINDINGS_INTERVAL_MS;
  /** Report ids this process has seen reported: a window is mined once per process. */
  const seen = new Set<string>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  // Ticks run one at a time, so two ticks in one window never both record.
  let chain: Promise<unknown> = Promise.resolve();

  /** Records the window's report; resolves false when the window has one with other content. */
  async function record(window: FindingsWindow, reportId: string): Promise<boolean> {
    const entries = await source.ledger({ from: window.from, to: window.to });
    const report = mineFindings(entries, window, options.thresholds);
    const markdown = await blobs.put(renderFindingsMarkdown(report), "text/markdown");
    const json = await blobs.put(renderFindingsJson(report), "application/json");
    const key = `findings:${reportId}`;
    try {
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
          key,
        },
      ]);
      return true;
    } catch (error) {
      // Only this append's own conflict: everything before it (mining, the blobs) is a failure.
      if (isOwnKeyConflict(error, key)) return false;
      throw error;
    }
  }

  async function once(): Promise<FindingsTick> {
    if (closed) return { status: "stopped" };
    const window = completedWeek(now());
    const reportId = findingsReportId(window);
    if (seen.has(reportId)) return { status: "reported", reportId, window };
    try {
      // Recorded now, or the window has a report recorded with other content, by an earlier run
      // whose mining saw a different ledger. That report stands.
      await record(window, reportId);
      seen.add(reportId);
      return { status: "reported", reportId, window };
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

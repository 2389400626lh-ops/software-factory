/**
 * Insights v0 (architecture plan §5.10 item 7): pure functions over ledger entries. The metric
 * definitions are in the README ("Insights"); the server and the web app compute the same numbers
 * from the same entries.
 */

import type { LedgerEntry, LedgerOutcomeValue } from "@agentrail/contracts";

export type InsightsOptions = {
  /** Inclusive lower bound on an entry's time (finishedAt, else updatedAt), RFC 3339. */
  readonly from?: string;
  /** Exclusive upper bound, RFC 3339. */
  readonly to?: string;
  /** How many failure fingerprints and flaky tests to list. Default 10. */
  readonly top?: number;
};

/** Nearest-rank percentiles, the same definition apps/web/src/model/insights.ts uses. */
export type Distribution = {
  readonly count: number;
  readonly p50: number | null;
  readonly p90: number | null;
};

export type KindInsights = {
  /** The task kind, or '*' for the totals row. */
  readonly taskKind: string;
  /** Entries in the window, pending ones included. */
  readonly runs: number;
  readonly pending: number;
  readonly outcomes: Readonly<Record<LedgerOutcomeValue, number>>;
  /** Accepted (untouched or after edits) or reverted: the change landed. */
  readonly landed: number;
  /**
   * Shares of landed changes, in percent, as the web app's `acceptance()` gives them. Null when
   * nothing landed.
   */
  readonly acceptance: {
    readonly untouched: number;
    readonly afterEdits: number;
    readonly reverted: number;
  } | null;
  /** Landed ÷ decided (everything but pending), in percent. */
  readonly acceptanceRate: number | null;
  /** Reverted ÷ landed, in percent. */
  readonly revertRate: number | null;
  /** All spend in the window, pending runs included. */
  readonly costUsd: number;
  /**
   * Spend on decided runs ÷ runs accepted and not reverted. Failed and rejected work is part of
   * the price of accepted work; pending runs wait until they are decided.
   */
  readonly costPerAcceptedUsd: number | null;
  /** Share of decisions the autonomy policy made, in percent (decidedBy auto ÷ human or auto). */
  readonly autonomyPercent: number | null;
  readonly time: {
    /** Run creation to outcome, decided runs only. */
    readonly wallClockMs: Distribution;
    readonly agentActiveMs: Distribution;
    /** Only where a person decided. */
    readonly approvalLatencyMs: Distribution;
    /** Summed where a client measured it; null when none did. */
    readonly humanReviewMs: number | null;
  };
};

export type FingerprintInsight = {
  readonly gate: string;
  readonly fingerprint: string;
  /** Results that carried it. */
  readonly count: number;
  /** Entries it appeared in. */
  readonly runs: number;
  readonly taskKinds: string[];
  readonly lastSeen: string;
};

export type FlakyInsight = {
  readonly gate: string;
  /** The test, or null for a gate flagged flaky without test names. */
  readonly test: string | null;
  readonly runs: number;
  readonly lastSeen: string;
};

export type Insights = {
  readonly window: { readonly from?: string; readonly to?: string };
  readonly totals: KindInsights;
  /** Sorted by task kind. */
  readonly byKind: KindInsights[];
  /** Sorted by count, then runs, descending. */
  readonly topFingerprints: FingerprintInsight[];
  /** Sorted by runs, descending. */
  readonly flakyTests: FlakyInsight[];
};

const OUTCOMES: readonly LedgerOutcomeValue[] = [
  "pending",
  "accepted_untouched",
  "accepted_after_edits",
  "rejected",
  "abandoned",
  "reverted",
];

/** When an entry counts for the time window: when it finished, else its latest event. */
export const entryTime = (entry: LedgerEntry): string => entry.finishedAt ?? entry.updatedAt;

export function inWindow(
  entry: LedgerEntry,
  options: Pick<InsightsOptions, "from" | "to">,
): boolean {
  const t = Date.parse(entryTime(entry));
  return (
    (options.from === undefined || t >= Date.parse(options.from)) &&
    (options.to === undefined || t < Date.parse(options.to))
  );
}

export const isAccepted = (value: LedgerOutcomeValue): boolean =>
  value === "accepted_untouched" || value === "accepted_after_edits";

/** Nearest rank; p in 0–100. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] ?? null;
}

export function distribution(values: readonly number[]): Distribution {
  return { count: values.length, p50: percentile(values, 50), p90: percentile(values, 90) };
}

const pct = (part: number, whole: number): number | null =>
  whole === 0 ? null : (100 * part) / whole;
const round6 = (value: number): number => Math.round(value * 1e6) / 1e6;

export function summarize(taskKind: string, entries: readonly LedgerEntry[]): KindInsights {
  const outcomes = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<
    LedgerOutcomeValue,
    number
  >;
  for (const entry of entries) outcomes[entry.outcome.value] += 1;
  const decided = entries.filter((e) => e.outcome.value !== "pending");
  const accepted = outcomes.accepted_untouched + outcomes.accepted_after_edits;
  const landed = accepted + outcomes.reverted;
  const sum = (list: readonly LedgerEntry[]) => round6(list.reduce((s, e) => s + e.cost.usd, 0));
  const approvals = decided.filter((e) => e.outcome.decidedBy !== "none");
  const reviewed = entries.filter((e) => e.time.humanReviewMs !== undefined);
  return {
    taskKind,
    runs: entries.length,
    pending: outcomes.pending,
    outcomes,
    landed,
    acceptance:
      landed === 0
        ? null
        : {
            untouched: (100 * outcomes.accepted_untouched) / landed,
            afterEdits: (100 * outcomes.accepted_after_edits) / landed,
            reverted: (100 * outcomes.reverted) / landed,
          },
    acceptanceRate: pct(landed, decided.length),
    revertRate: pct(outcomes.reverted, landed),
    costUsd: sum(entries),
    costPerAcceptedUsd: accepted === 0 ? null : round6(sum(decided) / accepted),
    autonomyPercent: pct(
      approvals.filter((e) => e.outcome.decidedBy === "auto").length,
      approvals.length,
    ),
    time: {
      wallClockMs: distribution(decided.map((e) => e.time.wallClockMs)),
      agentActiveMs: distribution(
        decided.flatMap((e) => (e.time.agentActiveMs === undefined ? [] : [e.time.agentActiveMs])),
      ),
      approvalLatencyMs: distribution(
        decided.flatMap((e) =>
          e.outcome.decidedBy === "human" && e.time.approvalLatencyMs !== undefined
            ? [e.time.approvalLatencyMs]
            : [],
        ),
      ),
      humanReviewMs:
        reviewed.length === 0
          ? null
          : reviewed.reduce((s, e) => s + (e.time.humanReviewMs ?? 0), 0),
    },
  };
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const later = (a: string, b: string): string => (Date.parse(a) >= Date.parse(b) ? a : b);

export function topFingerprints(entries: readonly LedgerEntry[], top = 10): FingerprintInsight[] {
  const found = new Map<
    string,
    {
      gate: string;
      fingerprint: string;
      count: number;
      runs: number;
      kinds: Set<string>;
      lastSeen: string;
    }
  >();
  for (const entry of entries) {
    for (const gate of entry.gates) {
      for (const { fingerprint, count } of gate.fingerprints) {
        const key = JSON.stringify([gate.gate, fingerprint]);
        const row = found.get(key) ?? {
          gate: gate.gate,
          fingerprint,
          count: 0,
          runs: 0,
          kinds: new Set<string>(),
          lastSeen: entryTime(entry),
        };
        row.count += count;
        row.runs += 1;
        row.kinds.add(entry.taskKind.value);
        row.lastSeen = later(row.lastSeen, entryTime(entry));
        found.set(key, row);
      }
    }
  }
  return [...found.values()]
    .sort(
      (a, b) =>
        b.count - a.count ||
        b.runs - a.runs ||
        byText(a.gate, b.gate) ||
        byText(a.fingerprint, b.fingerprint),
    )
    .slice(0, top)
    .map(({ kinds, ...row }) => ({ ...row, taskKinds: [...kinds].sort() }));
}

export function flakyTests(entries: readonly LedgerEntry[], top = 10): FlakyInsight[] {
  const found = new Map<string, FlakyInsight & { runs: number }>();
  const note = (gate: string, test: string | null, entry: LedgerEntry) => {
    const key = JSON.stringify([gate, test]);
    const row = found.get(key);
    found.set(
      key,
      row
        ? { ...row, runs: row.runs + 1, lastSeen: later(row.lastSeen, entryTime(entry)) }
        : { gate, test, runs: 1, lastSeen: entryTime(entry) },
    );
  };
  for (const entry of entries) {
    for (const gate of entry.gates) {
      if (!gate.flaky) continue;
      const tests = gate.flakyTests ?? [];
      if (tests.length === 0) note(gate.gate, null, entry);
      for (const test of tests) note(gate.gate, test, entry);
    }
  }
  return [...found.values()]
    .sort((a, b) => b.runs - a.runs || byText(a.gate, b.gate) || byText(a.test ?? "", b.test ?? ""))
    .slice(0, top);
}

/** Every Insights v0 number for the entries in the window. */
export function insights(entries: readonly LedgerEntry[], options: InsightsOptions = {}): Insights {
  const scoped = entries.filter((entry) => inWindow(entry, options));
  const kinds = [...new Set(scoped.map((e) => e.taskKind.value))].sort(byText);
  return {
    window: {
      ...(options.from === undefined ? {} : { from: options.from }),
      ...(options.to === undefined ? {} : { to: options.to }),
    },
    totals: summarize("*", scoped),
    byKind: kinds.map((kind) =>
      summarize(
        kind,
        scoped.filter((e) => e.taskKind.value === kind),
      ),
    ),
    topFingerprints: topFingerprints(scoped, options.top ?? 10),
    flakyTests: flakyTests(scoped, options.top ?? 10),
  };
}

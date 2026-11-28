/**
 * The budget book (ADR-0019 §6, P2-40a): the spend the coordinator has recorded and the
 * reservations open now, as one global projection of the run domain (`budget`). The transaction
 * that admits a run reads it with every other projection, so admission sees every reservation
 * committed before it: write transactions are serial on the coordinator (one commit each,
 * chained; on Postgres each takes the store's transaction lock first).
 *
 * It folds, from the run streams:
 * - `work_item.created` and `run.created`: a run's repository, workflow and the groups owning its
 *   repository when it was created (`run.created.groups`), kept while the run is open;
 * - `budget.reserved`: the run's reservation (`usd`, and `spentUsd` from 0), and its groups: every
 *   group owning the repository when that admission decided, with a limit or not
 *   (`budget.reserved.groups`, P2-R1b 4), in place of its creation's (P2-R1 H5). Its hold and its
 *   spend count against the groups that admitted it, as every later admission reads them, so a
 *   group that gains a limit later in the window sees the run. A reservation recorded before
 *   `groups` existed: one admitted later than its creation (refused at admission first,
 *   `budget_exceeded`, then retried or admitted at its window's end) takes the group scopes it
 *   names, which are the owning groups that had a limit then (an owner without one isn't in the
 *   run's stream, so it can't be recovered); one admitted in the transaction that created it
 *   keeps `run.created.groups`, read in that same transaction, which is exact;
 * - `stage.completed` with a cost: one spend delta per run and UTC day (the windows are UTC days
 *   and months, so a day's sum is exact for both), added to the run's reservation too;
 * - `budget.released`: the reservation ends; its spend stays in the windows;
 * - the run's final `run.status_changed`: its open-run record goes (`budget.released` comes first
 *   in that transaction).
 *
 * The deltas of months before the newest event's are dropped, so the row holds one UTC month of
 * spend: admission and the budgets route read this month's. Pure over the events, so a replay
 * of the log builds the same row.
 *
 * P2-F76 (P2-R1 H6): it is a versioned projection (`BUDGET_BOOK_VERSION`). A store written before
 * the book existed (or before its fold last changed) has its row folded from the whole log by
 * core, once, in the coordinator's first transaction, before anything that transaction decides
 * reads it, so admission never sees a book missing what the log holds: this month's spend, and
 * the runs still open, whose later usage then counts. A run created before Wave 4 recorded no
 * groups, so its spend counts in its workflow's, repository's and the team's windows, and in no
 * group's. A replica folds the row in memory until it ingests its next commit.
 */
import type { EventEnvelope, Usage } from "@agentrail/contracts";
import type { Json } from "@agentrail/core";
import type { BudgetBook, BudgetReservation, SpendDelta } from "./contract.ts";
import { TERMINAL } from "./state.ts";

/** The projection's name, beside the run domain's `run` and `active`. */
export const BUDGET_BOOK = "budget";
/**
 * The version of the book's fold. Raise it when `reduceBook` changes what it keeps: every store
 * then folds its row from the whole log again, once.
 */
export const BUDGET_BOOK_VERSION = 1;

type BookRun = {
  workflow: string;
  repo?: string;
  /** The groups its hold and spend count against: its creation's, or its admission's. */
  groups: string[];
  reservation?: { usd: number; spentUsd: number; at: number };
  /** Refused at admission since it was created: its admission decides its groups again. */
  refused?: true;
};

export type BudgetBookState = {
  /** Every run not yet ended, by id. */
  runs: Record<string, BookRun>;
  /** One delta per run and UTC day, keyed `<runId>@<day start>`. */
  spend: Record<string, SpendDelta>;
};

export const EMPTY_BOOK: BudgetBookState = { runs: {}, spend: {} };

const DAY_MS = 86_400_000;
const dayStart = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;
/** The UTC calendar month containing `ms`: `[start, end)`. */
export function monthWindow(ms: number): { start: number; end: number } {
  const d = new Date(ms);
  return {
    start: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1),
    end: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1),
  };
}
/** The UTC day containing `ms`: `[start, end)`. */
export const dayWindow = (ms: number) => ({ start: dayStart(ms), end: dayStart(ms) + DAY_MS });

const BOOK_EVENTS = new Set([
  "work_item.created",
  "run.created",
  "budget.reserved",
  "budget.released",
  "stage.completed",
  "run.status_changed",
]);

const costOf = (usage: Usage | undefined) => {
  const usd = usage?.costUsd;
  return typeof usd === "number" && Number.isFinite(usd) && usd > 0 ? usd : 0;
};

/** Folds one event into the book. Returns `book` itself when nothing changed. */
export function reduceBook(book: BudgetBookState, e: EventEnvelope): BudgetBookState {
  if (!e.stream.startsWith("run:") || !BOOK_EVENTS.has(e.type)) return book;
  const runId = e.stream.slice(4);
  const p = e.payload as Record<string, unknown>;
  const at = Date.parse(e.occurredAt);
  const run = book.runs[runId];
  const next = (runs: Record<string, BookRun>, spend = book.spend): BudgetBookState => ({
    runs,
    spend: prune(spend, at),
  });
  switch (e.type) {
    case "work_item.created": {
      if (run) return book;
      const repo = (p.workItem as { repo?: unknown } | undefined)?.repo;
      return next({
        ...book.runs,
        [runId]: { workflow: "", ...(typeof repo === "string" ? { repo } : {}), groups: [] },
      });
    }
    case "run.created": {
      if (!run) return book;
      const template = p.template as { name?: unknown } | undefined;
      const groups = Array.isArray(p.groups) ? p.groups.filter((g) => typeof g === "string") : [];
      return next({
        ...book.runs,
        [runId]: {
          ...run,
          workflow: typeof template?.name === "string" ? template.name : "",
          groups,
        },
      });
    }
    case "budget.reserved": {
      if (!run || run.reservation) return book;
      const usd = typeof p.usd === "number" && p.usd > 0 ? p.usd : 0;
      const { refused, ...rest } = run;
      // The groups owning the repository at this admission, limited or not, as it recorded them
      // (P2-R1b 4). Recorded before `groups` existed: admitted after a refusal, the groups with
      // a limit that admission checked (its group scopes); at once, its creation's.
      const groups = Array.isArray(p.groups)
        ? unique(p.groups)
        : refused
          ? groupScopes(p.scopes)
          : run.groups;
      return next({
        ...book.runs,
        [runId]: { ...rest, groups, reservation: { usd, spentUsd: 0, at } },
      });
    }
    case "budget.released": {
      if (!run?.reservation) return book;
      const { reservation: _gone, ...rest } = run;
      return next({ ...book.runs, [runId]: rest });
    }
    case "stage.completed": {
      const usd = costOf(p.usage as Usage | undefined);
      if (usd === 0 || !run) return book;
      const day = dayStart(at);
      const key = `${runId}@${day}`;
      const held = book.spend[key];
      const delta: SpendDelta = held
        ? { ...held, usd: held.usd + usd }
        : {
            id: key,
            runId,
            workflow: run.workflow,
            ...(run.repo === undefined ? {} : { repo: run.repo }),
            groups: [...run.groups],
            usd,
            at: day,
          };
      const runs = run.reservation
        ? {
            ...book.runs,
            [runId]: {
              ...run,
              reservation: { ...run.reservation, spentUsd: run.reservation.spentUsd + usd },
            },
          }
        : book.runs;
      return next(runs, { ...book.spend, [key]: delta });
    }
    case "run.status_changed": {
      if (!run) return book;
      // Refused at admission (it holds nothing yet): the admission that starts it decides.
      if (p.to === "blocked" && p.reason === "budget_exceeded" && !run.reservation)
        return run.refused ? book : next({ ...book.runs, [runId]: { ...run, refused: true } });
      if (!TERMINAL.has(p.to as never)) return book;
      const { [runId]: _ended, ...runs } = book.runs;
      return next(runs);
    }
  }
  return book;
}

/** The strings among `ids`, unique, in their order. */
const unique = (ids: readonly unknown[]): string[] => [
  ...new Set(ids.filter((id): id is string => typeof id === "string")),
];

/** The group ids among `budget.reserved.scopes`, unique, in their order. */
function groupScopes(scopes: unknown): string[] {
  if (!Array.isArray(scopes)) return [];
  return unique(
    scopes.map((s) =>
      typeof s === "object" && s !== null && s.kind === "group" ? (s.id as unknown) : undefined,
    ),
  );
}

/** Drops the deltas of months before the one containing `at`. */
function prune(spend: Record<string, SpendDelta>, at: number): Record<string, SpendDelta> {
  if (Number.isNaN(at)) return spend;
  const start = monthWindow(at).start;
  let dropped = false;
  const kept: Record<string, SpendDelta> = {};
  for (const [key, delta] of Object.entries(spend)) {
    if (delta.at < start) dropped = true;
    else kept[key] = delta;
  }
  return dropped ? kept : spend;
}

/** The run domain's `budget` projection. */
export const budgetBookProjection = {
  appliesTo: (e: EventEnvelope) => e.stream.startsWith("run:") && BOOK_EVENTS.has(e.type),
  version: BUDGET_BOOK_VERSION,
  initial: EMPTY_BOOK as unknown as Json,
  reduce: (state: Json, e: EventEnvelope) =>
    reduceBook(state as unknown as BudgetBookState, e) as unknown as Json,
};

/** The `BudgetBook` over the projection's row. */
export function budgetBookOf(state: unknown): BudgetBook {
  const book = (state ?? EMPTY_BOOK) as BudgetBookState;
  return {
    spend(window) {
      return Object.values(book.spend ?? {}).filter(
        (d) => d.at >= window.start && d.at < window.end,
      );
    },
    reservations(): BudgetReservation[] {
      return Object.entries(book.runs ?? {}).flatMap(([runId, r]) =>
        r.reservation === undefined
          ? []
          : [
              {
                runId,
                workflow: r.workflow,
                ...(r.repo === undefined ? {} : { repo: r.repo }),
                groups: [...r.groups],
                usd: r.reservation.usd,
                spentUsd: r.reservation.spentUsd,
                at: r.reservation.at,
              },
            ],
      );
    },
  };
}

/** The book in a transaction's projections (`views.budget`). */
export const bookIn = (views: Readonly<Record<string, unknown>>) =>
  budgetBookOf(views[BUDGET_BOOK]);

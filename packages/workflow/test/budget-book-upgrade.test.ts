/**
 * The budget book on a store written before it existed (P2-F76, P2-R1 H6). A store from before
 * Wave 4 has run events with measured spend and no `budget` row. The book is a versioned global
 * projection, so the coordinator's first transaction folds it from the whole log, and admission
 * never reads a book missing this month's spend; an open run's later usage is counted too.
 */
import type { EventEnvelope } from "@agentrail/contracts";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import { admit } from "../../budgets/src/admission.ts";
import { budgetBookOf, EMPTY_BOOK, reduceBook } from "../src/budget-book.ts";
import {
  type BudgetPolicy,
  compileFactory,
  memoryBlobStore,
  memoryStore,
  simpleBudgetPolicy,
} from "../src/index.ts";
import { factoryYaml, loadAgent, reviewer, runnerYaml, START, setup } from "./fixture.ts";

const ROW = JSON.stringify(["budget"]);
const MARKER = "projection-version:budget";

/**
 * The store as an engine from before Wave 4 wrote it: one with no budget book, so it never writes
 * the book's row or its version, and never finds them.
 */
function beforeTheBook(store: EventStore): EventStore {
  const hidden = (bucket: string, key: string) =>
    (bucket === "projection" && key === ROW) || (bucket === "clock" && key === MARKER);
  return {
    transaction: (work) =>
      store.transaction((tx) => {
        const old: StoreTransaction = {
          ...tx,
          get: (bucket, key) =>
            hidden(bucket, key) ? Promise.resolve(undefined) : tx.get(bucket, key),
          put: (bucket, key, value) =>
            hidden(bucket, key) ? Promise.resolve() : tx.put(bucket, key, value),
          projectionRows: async () => (await tx.projectionRows()).filter((r) => r.key !== ROW),
        };
        return work(old);
      }),
    close: () => store.close(),
  };
}

const admitting: BudgetPolicy = { ...simpleBudgetPolicy(), admit };

describe("the budget book on an upgraded store (H6)", () => {
  it("is folded from the whole log before admission reads it, and keeps an open run's later spend", async () => {
    const compiled = await compileFactory(
      [factoryYaml({ budgets: { daily: { max_cost_usd: 3 } } }), runnerYaml],
      { loadAgent },
    );
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
    const factory = compiled.value;
    const store = memoryStore();
    const blobs = memoryBlobStore();
    const clock = { now: START };

    // Before Wave 4: no admission, no book. The run spends $1 a stage and waits for its review.
    const old = await setup({
      factory,
      store: beforeTheBook(store),
      blobs,
      clock,
      budget: simpleBudgetPolicy(),
      costUsd: 1,
    });
    const first = await old.submit({ dedupeKey: "acme/app#1" });
    await old.drain();
    expect((await old.view(first)).status).toBe("awaiting_approval");
    const row = () => store.transaction((tx) => tx.get("projection", ROW));
    expect(await row()).toBeUndefined();

    // This version, on the same store: the first transaction folds the book from the log.
    const now = await setup({ factory, store, blobs, clock, budget: admitting, costUsd: 1 });
    const second = await now.submit({ dedupeKey: "acme/app#2" });
    expect((await now.view(second)).current).toMatchObject({
      kind: "blocked",
      reason: "budget_exceeded",
      budget: { scope: { kind: "factory" }, window: "daily", limitUsd: 3, spentUsd: 2 },
    });

    // The open run spends again (its change is sent back), and the book counts it.
    expect((await now.decide(first, "request_changes", reviewer, "Handle empty input.")).ok).toBe(
      true,
    );
    await now.drain();
    const third = await now.submit({ dedupeKey: "acme/app#3" });
    expect((await now.view(third)).current).toMatchObject({
      reason: "budget_exceeded",
      budget: { spentUsd: 3 },
    });

    // The installed row is the full fold of the log, and a replay agrees.
    const full = (await now.events()).reduce(reduceBook, EMPTY_BOOK);
    expect(JSON.parse((await row()) ?? "null")).toEqual(JSON.parse(JSON.stringify(full)));
    expect(await store.transaction((tx) => tx.get("clock", MARKER))).toBe("1");
    expect((await now.checkLog()).matches).toBe(true);
  });
});

/** A run event as the book folds it: its stream, type, payload and time. */
const runEvent = (runId: string, type: string, payload: Record<string, unknown>, at: number) =>
  ({
    stream: `run:${runId}`,
    type,
    payload,
    occurredAt: new Date(at).toISOString(),
  }) as unknown as EventEnvelope;

/** A run created owning `created`, refused at admission, then admitted by `reserved`. */
function retried(created: string[], reserved: Record<string, unknown>) {
  const events = [
    runEvent("r1", "work_item.created", { workItem: { repo: "acme/app" } }, START),
    runEvent(
      "r1",
      "run.created",
      { template: { name: "dev.issue-to-pr" }, groups: created },
      START,
    ),
    runEvent("r1", "run.status_changed", { to: "blocked", reason: "budget_exceeded" }, START),
    runEvent("r1", "budget.reserved", { usd: 2, basis: "estimate", ...reserved }, START + 1),
    runEvent("r1", "stage.completed", { usage: { costUsd: 0.25 } }, START + 2),
  ];
  const book = budgetBookOf(events.reduce(reduceBook, EMPTY_BOOK));
  return {
    reservation: book.reservations()[0]?.groups,
    spend: book.spend({ start: 0, end: Number.MAX_SAFE_INTEGER })[0]?.groups,
  };
}

describe("a retried run's groups in the book (P2-R1b 4)", () => {
  it("takes every owning group the admission recorded, limited or not", () => {
    // `web` had a limit at the admission and `platform` didn't: both own the repository.
    expect(
      retried(["platform"], {
        scopes: [{ kind: "group", id: "web" }],
        groups: ["web", "platform"],
      }),
    ).toEqual({ reservation: ["web", "platform"], spend: ["web", "platform"] });
  });

  it("falls back to the limited group scopes for a reservation recorded before `groups`", () => {
    // What history holds for such a reservation: the groups with a limit at that admission. An
    // owning group with none then isn't in the run's stream, so it isn't recovered.
    expect(
      retried(["platform"], { scopes: [{ kind: "group", id: "web" }, { kind: "factory" }] }),
    ).toEqual({ reservation: ["web"], spend: ["web"] });
  });
});

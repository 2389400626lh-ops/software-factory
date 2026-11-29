/**
 * The ledger plugged into packages/core's engine: events go through the real projection store,
 * and `replay()` rebuilds the same row from the log.
 */

import { type EventEnvelope, validate } from "@agentrail/contracts";
import { type Domain, engine, type Json } from "@agentrail/core";
import { openSqlite } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import {
  entriesFromStreams,
  entriesOf,
  type LedgerState,
  type LedgerStreamRow,
  ledgerProjection,
  ledgerStreamProjection,
  projectLedger,
} from "../src/index.ts";
import { exampleEvents, gatePass, hash, makeLog, resolve, startRun } from "./support.ts";

// The test picks the SQLite driver for its runtime (ADR-0007); each import is lazy.
const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

type Body = { type: string; typeVersion: number; payload: Json };

const domain: Domain<Body, { ledger: LedgerState; ledgerStreams: LedgerStreamRow }> = {
  projections: {
    ledgerStreams: ledgerStreamProjection,
    ledger: ledgerProjection,
  },
  decide: (command) => [command.body],
  accepts: (event) => validate("Event", event).ok,
};

function verifyOnlyLog(): EventEnvelope[] {
  const log = makeLog("gh");
  const { runStream } = startRun(log.emit, {
    run: "r_v1",
    labels: ["kind:deps"],
    requester: { kind: "bot", id: "renovate[bot]" },
  });
  gatePass(log.emit, runStream, "r_v1", {
    pass: "p1",
    artifact: hash(1),
    gates: [{ gate: "tests", result: "pass" }],
    outcome: "satisfied",
  });
  resolve(log.emit, runStream, "r_v1", "merged", { artifact: hash(1) });
  return log.events;
}

describe("the ledger as a core projection", () => {
  it("matches a plain fold, and replay rebuilds the same row", async () => {
    // Core's engine reserves effect.succeeded for its own outbox results (a different payload
    // from the catalog's), so the example run goes in without its effect events: its outcome then
    // rests on the approval and the final status.
    const source = [
      ...exampleEvents().filter(
        (e) =>
          (e.stream === "work_item:w_482" || e.stream === "run:r_8f2c") &&
          !e.type.startsWith("effect."),
      ),
      ...verifyOnlyLog(),
    ];
    let now = 0;
    const store = await openSqlite(sqliteOpen, ":memory:");
    const factory = engine(store, "coord", domain, () => now);
    for (const event of source) {
      now = Date.parse(event.occurredAt);
      const result = await factory.handle({
        key: `k-${event.id}`,
        stream: event.stream,
        actor: event.actor,
        body: { type: event.type, typeVersion: event.typeVersion, payload: event.payload as Json },
      });
      expect(result, `${event.id} ${event.type}`).toMatchObject({ ok: true });
    }

    const live = (await factory.projections("run:r_v1")).ledger;
    const history = await factory.history();
    const rows = await Promise.all(
      [...new Set(history.map((e) => e.stream))].map(
        async (stream) => (await factory.projections(stream)).ledgerStreams,
      ),
    );
    expect(JSON.stringify(entriesFromStreams(rows))).toBe(JSON.stringify(projectLedger(history)));
    expect(entriesOf(live)).toEqual(projectLedger(history));
    expect(entriesOf(live).map((e) => [e.runId, e.outcome.value])).toEqual([
      ["r_8f2c", "accepted_untouched"],
      ["r_v1", "accepted_untouched"],
    ]);

    const { rebuilt, matches } = await factory.replay();
    expect(matches).toBe(true);
    expect(rebuilt.ledger).toEqual(live);
  });
});

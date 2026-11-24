import { validate } from "@agentrail/contracts";
import { openSqlite } from "@agentrail/store";
import fc from "fast-check";
import { expect, it } from "vitest";
import { type CatalogSnapshot, type Command, decideCatalog, reduceCatalog } from "../src/index.ts";
import { driver, sys } from "./fixture.ts";

// The test picks the SQLite driver for its runtime (ADR-0007); each import is lazy.
const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

const statusCommands = [
  { type: "pause" },
  { type: "resume" },
  { type: "start" },
  { type: "provisioned" },
  { type: "block", reason: "budget_exceeded" },
  { type: "retry" },
  { type: "cancel" },
  { type: "timer_fired" },
  { type: "no_op", reason: "Duplicate work item." },
  { type: "fail", reason: "The worker stopped." },
] as const satisfies readonly Command[];

it("validates every emitted catalog event across generated command sequences", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("queued", "question", "budget_block"),
      fc.array(fc.tuple(fc.constantFrom(...statusCommands), fc.boolean()), {
        minLength: 1,
        maxLength: 30,
      }),
      (initial, commands) => {
        const d = driver({ runId: "r_catalog", waitMs: 1000 });
        if (initial === "question") {
          d.run();
          d.send({ type: "ask", question: "Which scope?" });
        }
        if (initial === "budget_block") d.send({ type: "block", reason: "budget_exceeded" });
        let snapshot: CatalogSnapshot = { run: d.s, lastEventId: "local:1" };
        let seq = 2;
        for (const [command, stale] of commands) {
          const { run } = snapshot;
          const revision = stale ? run.revision - 1 : run.revision;
          const at = command.type === "timer_fired" && run.wait ? run.wait.deadline : run.at + 1;
          const result = decideCatalog({ command, revision }, snapshot, {
            id: `local:${seq}`,
            node: "local",
            seq,
            hlc: String(seq),
            actor: sys,
            occurredAt: new Date(at).toISOString(),
            stream: "run:r_catalog",
          });
          if (!d.attempt(command, sys, at, revision)) {
            expect(result).toEqual({ kind: "rejected" });
            continue;
          }
          if (result.kind !== "event") throw Error(JSON.stringify(result));
          const validated = validate("Event", JSON.parse(JSON.stringify(result.event)));
          if (!validated.ok) throw Error(JSON.stringify(validated.errors));
          snapshot = reduceCatalog(snapshot, validated.value);
          expect(snapshot).toEqual(result.snapshot);
          expect(snapshot.run).toEqual(d.s);
          seq++;
        }
      },
    ),
    { numRuns: 300 },
  );
});

it("replays only the transition bound to the previous run event", () => {
  const d = driver({ runId: "r_catalog" });
  const snapshot: CatalogSnapshot = { run: d.s, lastEventId: "local:1" };
  const envelope = {
    id: "local:2" as const,
    node: "local",
    seq: 2,
    hlc: "2",
    stream: "run:r_catalog",
    occurredAt: new Date(d.s.at + 1).toISOString(),
    actor: sys,
  };
  const request = { revision: d.s.revision, command: { type: "start" } } as const;
  const result = decideCatalog(request, snapshot, envelope);
  if (result.kind !== "event") throw Error(JSON.stringify(result));
  const { event } = result;
  expect(reduceCatalog(snapshot, { ...event, causationId: "other:1" })).toBe(snapshot);
  expect(reduceCatalog(snapshot, { ...event, payload: { ...event.payload, to: "running" } })).toBe(
    snapshot,
  );
  expect(reduceCatalog(snapshot, { ...event, actor: { kind: "user", id: "alice" } })).toBe(
    snapshot,
  );
  expect(decideCatalog({ ...request, revision: 0 }, snapshot, envelope)).toEqual({
    kind: "rejected",
  });
  d.send(request.command);
  const next = reduceCatalog(snapshot, event);
  expect(next.run).toEqual(d.s);
  expect(reduceCatalog(next, event)).toBe(next);
});

it("reports missing catalog metadata for a legal transition", () => {
  const d = driver({ runId: "r_catalog" });
  d.run();
  const request = { revision: d.s.revision, command: { type: "lease_expired" } } as const;
  expect(
    decideCatalog(
      request,
      { run: d.s, lastEventId: "local:1" },
      {
        id: "local:2",
        node: "local",
        seq: 2,
        hlc: "2",
        stream: "run:r_catalog",
        occurredAt: new Date(d.s.at + 1).toISOString(),
        actor: sys,
      },
    ),
  ).toEqual({ kind: "catalog_gap" });
});

it("appends a catalog event to SQLite and replays its stored envelope", async () => {
  const d = driver({ runId: "r_catalog" });
  const snapshot: CatalogSnapshot = { run: d.s, lastEventId: "local:1" };
  const envelope = {
    id: "local:2" as const,
    node: "local",
    seq: 2,
    hlc: "2",
    stream: "run:r_catalog",
    occurredAt: new Date(d.s.at + 1).toISOString(),
    actor: sys,
  };
  const result = decideCatalog(
    { revision: d.s.revision, command: { type: "start" } },
    snapshot,
    envelope,
  );
  if (result.kind !== "event") throw Error(JSON.stringify(result));
  const created = d.log[0];
  if (!created) throw Error("missing creation fact");
  const db = await openSqlite(sqliteOpen, ":memory:");
  try {
    await db.transaction(async (tx) => {
      await tx.append({ ...envelope, ...created, id: snapshot.lastEventId, seq: 1, hlc: "1" });
      await tx.append(result.event);
    });
    const stored = await db.transaction((tx) => tx.event(result.event.id));
    const validated = validate("Event", stored);
    if (!validated.ok) throw Error(JSON.stringify(validated.errors));
    expect(reduceCatalog(snapshot, validated.value)).toEqual(result.snapshot);
  } finally {
    await db.close();
  }
});

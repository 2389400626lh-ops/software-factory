/**
 * The weekly findings report wired into `factory up` (P2-48 for P2-44): the coordinator that
 * writes, solo or a team's, records the last whole week's `findings.reported` when it starts, a
 * restart in the same week records none, and a replica's store starts no schedule. The clock is
 * injected (`AgentsRuntime.now`), pinned to a Wednesday.
 */
import { join } from "node:path";
import { engine } from "@agentrail/core";
import { openSqlite } from "@agentrail/store";
import { afterEach, describe, expect, it } from "vitest";
import { replicaDomain } from "../src/replica.ts";
import { allEvents, type Checkout, checkout, clockFrom } from "./wave4/support.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

// 2026-11-25 is a Wednesday: the last whole week is Monday 16 to Monday 23 November.
const WEDNESDAY = Date.parse("2026-11-25T10:00:00.000Z");
const WEEK = "findings_2026-11-16_2026-11-23";

const made: Checkout[] = [];
afterEach(async () => {
  for (const c of made.splice(0)) await c.dispose();
});

type Started = Parameters<typeof allEvents>[0];
const recorded = async (started: Started) =>
  (await allEvents(started)).filter((e) => e.type === "findings.reported");

/** The reports in the store, once `start`'s schedule has recorded one: polled, not ticked. */
async function reports(started: Started) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const found = await recorded(started);
    if (found.length > 0 || Date.now() > deadline) return found;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** The reports in the store after the schedule's ticks so far (one in progress is waited for). */
async function settled(started: Started) {
  await started.agents?.findings.tick();
  return recorded(started);
}

describe("factory up's findings schedule", () => {
  it("records the week's report at a solo start, and none at a restart in the same week", async () => {
    const c = await checkout({});
    made.push(c);
    const first = await c.start({ rt: { now: clockFrom(WEDNESDAY) } });
    const recorded = await reports(first);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      stream: "findings",
      payload: { reportId: WEEK, window: { from: "2026-11-16T00:00:00.000Z" } },
    });
    // Both blobs are in the coordinator's blob store.
    const payload = recorded[0]?.payload as { markdown: string; json: string };
    expect(await first.agents?.blobs.get(payload.markdown)).not.toBeNull();
    expect(await first.agents?.blobs.get(payload.json)).not.toBeNull();
    await first.close();

    // A day later, same week: the store already has the window's report.
    const second = await c.start({ rt: { now: clockFrom(WEDNESDAY + 86_400_000) } });
    expect(await settled(second)).toHaveLength(1);
    expect(c.warnings.filter((w) => /findings/.test(w))).toEqual([]);
  }, 90_000);

  it("records it on a team's coordinator too", async () => {
    const c = await checkout({ short: true });
    made.push(c);
    const started = await c.start({ team: true, rt: { now: clockFrom(WEDNESDAY) } });
    expect(
      (await reports(started)).map((e) => (e.payload as { reportId: string }).reportId),
    ).toEqual([WEEK]);
  }, 90_000);

  it("starts no schedule on a replica's store: factory up refuses it, and records nothing", async () => {
    const c = await checkout({});
    made.push(c);
    const path = join(c.stateDir, "factory.sqlite");
    const store = await openSqlite(sqliteOpen, path);
    const replica = engine(store, "laptop", replicaDomain(), Date.now, { role: "replica" });
    expect(
      await replica.follow({
        epoch: 1,
        coordinator: "mini",
        writer: "workflow",
        key: "install:coordinator",
        how: "initial",
      }),
    ).toMatchObject({ ok: true });
    await store.close();

    await expect(c.start({ rt: { now: clockFrom(WEDNESDAY) } })).rejects.toThrow(/replica/);
    const reopened = await openSqlite(sqliteOpen, path);
    try {
      const history = await reopened.transaction((tx) => tx.history());
      expect(JSON.stringify(history)).not.toContain("findings.reported");
    } finally {
      await reopened.close();
    }
  }, 90_000);
});

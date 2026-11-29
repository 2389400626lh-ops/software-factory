/**
 * The weekly findings schedule (`wireFindings`, P2-44): one `findings.reported` per window, however
 * often the schedule starts in it, the store's key keeping it to one; a later mining that saw other
 * content is the same report, not a failure; the report stored as Markdown and JSON blobs; a failed
 * write retried in the same window; nothing after close. The store is the real event store
 * (coreSource over memoryStore), and the clock is injected.
 */
import type { EventId, FactoryEvent, LedgerEntry } from "@agentrail/contracts";
import { CoreAppendError, coreSource } from "@agentrail/server";
import { type BlobStore, memoryBlobStore, memoryStore } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { makeEntry } from "../../ledger/test/findings-ledgers.ts";
import { type FindingsSource, wireFindings } from "../src/up-findings.ts";

// 2026-11-25 is a Wednesday: the last whole week is Monday 16 to Monday 23 November.
const WEDNESDAY = Date.parse("2026-11-25T10:00:00.000Z");
const WEEK = "findings_2026-11-16_2026-11-23";
const DAY = 86_400_000;

async function setup() {
  const store = memoryStore();
  const source = await coreSource(store);
  const blobs = memoryBlobStore();
  let now = WEDNESDAY;
  const warnings: string[] = [];
  const schedule = (overrides: Partial<Parameters<typeof wireFindings>[0]> = {}) =>
    wireFindings({
      source,
      blobs,
      now: () => now,
      onWarning: (message) => warnings.push(message),
      ...overrides,
    });
  /** Every event in the log, in order. */
  async function events(): Promise<FactoryEvent[]> {
    const all: FactoryEvent[] = [];
    let after: EventId | undefined;
    for (;;) {
      const page = await source.events({ limit: 1000, ...(after === undefined ? {} : { after }) });
      if (!page.ok) throw new Error(page.error);
      all.push(...page.events);
      if (page.events.length < 1000) return all;
      after = page.events[page.events.length - 1]?.id;
    }
  }
  const reports = async () => (await events()).filter((e) => e.type === "findings.reported");
  return {
    source,
    blobs,
    warnings,
    schedule,
    reports,
    setNow(ms: number) {
      now = ms;
    },
  };
}

const text = (blob: { content: Uint8Array } | null) =>
  new TextDecoder().decode(blob?.content ?? new Uint8Array());

describe("the weekly findings schedule", () => {
  it("records one report per window, however often the schedule starts in it", async () => {
    const t = await setup();
    const first = t.schedule();
    expect(await first.tick()).toMatchObject({ status: "reported", reportId: WEEK });
    // A restart: a new schedule over the same store, started in the same week. Its mining is the
    // same content, so the store answers with the earlier event and records nothing.
    const restarted = t.schedule();
    expect(await restarted.start()).toMatchObject({ status: "reported", reportId: WEEK });
    // The first schedule, still running, looks again later in the week.
    t.setNow(WEDNESDAY + DAY);
    expect(await first.tick()).toMatchObject({ status: "reported", reportId: WEEK });
    await restarted.close();
    await first.close();
    expect(await t.reports()).toHaveLength(1);
    expect(t.warnings).toEqual([]);
  });

  it("a later mining that saw other content is the window's report, not a failure", async () => {
    const t = await setup();
    await t.schedule().tick();
    // After a restart the ledger holds an entry the first mining didn't see: the report's content
    // differs, and the store refuses it under the same key.
    const late: LedgerEntry = makeEntry({ n: "9", at: "2026-11-19T09:00:00.000Z" });
    const restarted = t.schedule({
      source: {
        append: (facts) => t.source.append(facts),
        ledger: async () => [late],
      } satisfies FindingsSource,
    });
    expect(await restarted.tick()).toMatchObject({ status: "reported", reportId: WEEK });
    await restarted.close();
    expect(t.warnings).toEqual([]);
    expect(await t.reports()).toHaveLength(1);
  });

  it("stores the report as Markdown and as JSON, and names them in the event", async () => {
    const t = await setup();
    await t.schedule().tick();
    const [event] = await t.reports();
    expect(event).toMatchObject({
      type: "findings.reported",
      typeVersion: 1,
      stream: "findings",
      actor: { kind: "system", component: "scheduler" },
      payload: {
        reportId: WEEK,
        window: { from: "2026-11-16T00:00:00.000Z", to: "2026-11-23T00:00:00.000Z" },
        findings: 0,
      },
    });
    const payload = (event as Extract<FactoryEvent, { type: "findings.reported" }>).payload;
    const markdown = await t.blobs.get(payload.markdown);
    expect(markdown?.mediaType).toBe("text/markdown");
    expect(text(markdown)).toBe(
      "No findings: the ledger has no entries from 2026-11-16T00:00:00.000Z to 2026-11-23T00:00:00.000Z.\n",
    );
    const json = await t.blobs.get(payload.json);
    expect(json?.mediaType).toBe("application/json");
    expect(JSON.parse(text(json))).toMatchObject({
      window: { from: "2026-11-16T00:00:00.000Z", to: "2026-11-23T00:00:00.000Z" },
      entries: 0,
      findings: [],
    });
  });

  it("records the next week's report once the week has ended", async () => {
    const t = await setup();
    const schedule = t.schedule();
    await schedule.tick();
    // Wednesday 2 December: the week to 30 November is complete.
    t.setNow(WEDNESDAY + 7 * DAY);
    expect(await schedule.tick()).toMatchObject({
      status: "reported",
      reportId: "findings_2026-11-23_2026-11-30",
    });
    await schedule.close();
    expect(await t.reports()).toHaveLength(2);
  });

  it("retries a failed write in the same window, and records one report", async () => {
    const t = await setup();
    let failures = 1;
    const flaky: BlobStore = {
      get: (hash) => t.blobs.get(hash),
      async put(content, mediaType) {
        if (failures-- > 0) throw new Error("disk full");
        return t.blobs.put(content, mediaType);
      },
    };
    const schedule = t.schedule({ blobs: flaky });
    expect(await schedule.tick()).toMatchObject({ status: "failed", reportId: WEEK });
    expect(t.warnings).toEqual([`Could not record the findings report ${WEEK}: disk full`]);
    expect(await t.reports()).toHaveLength(0);
    expect(await schedule.tick()).toMatchObject({ status: "reported", reportId: WEEK });
    expect(await schedule.tick()).toMatchObject({ status: "reported", reportId: WEEK });
    await schedule.close();
    expect(await t.reports()).toHaveLength(1);
  });

  it("a blob failure that ends like a key conflict is a failure, and the next tick retries", async () => {
    const t = await setup();
    let failures = 1;
    const conflicting: BlobStore = {
      get: (hash) => t.blobs.get(hash),
      async put(content, mediaType) {
        if (failures-- > 0) throw new Error("storage: key-conflict");
        return t.blobs.put(content, mediaType);
      },
    };
    const schedule = t.schedule({ blobs: conflicting });
    expect(await schedule.tick()).toMatchObject({ status: "failed", reportId: WEEK });
    expect(t.warnings).toEqual([
      `Could not record the findings report ${WEEK}: storage: key-conflict`,
    ]);
    expect(await t.reports()).toHaveLength(0);
    expect(await schedule.tick()).toMatchObject({ status: "reported", reportId: WEEK });
    await schedule.close();
    expect(await t.reports()).toHaveLength(1);
  });

  it("only the findings append's own key conflict counts as already reported", async () => {
    const t = await setup();
    let appends = 0;
    let other = true;
    const source: FindingsSource = {
      ledger: (query) => t.source.ledger(query),
      async append(facts) {
        appends++;
        // A conflict on some other key (a wrapped or relayed error) is not this window's report.
        if (other) throw new CoreAppendError("findings:findings_other", "key-conflict");
        return t.source.append(facts);
      },
    };
    const schedule = t.schedule({ source });
    expect(await schedule.tick()).toMatchObject({ status: "failed", reportId: WEEK });
    other = false;
    expect(await schedule.tick()).toMatchObject({ status: "reported", reportId: WEEK });
    await schedule.close();
    expect(appends).toBe(2);
    expect(await t.reports()).toHaveLength(1);
  });

  it("retries an unrelated append failure even when it has the old conflict message", async () => {
    const t = await setup();
    const message = `append findings:${WEEK}: key-conflict`;
    let failures = 1;
    const schedule = t.schedule({
      source: {
        ledger: (query) => t.source.ledger(query),
        async append(facts) {
          if (failures-- > 0) throw new Error(message);
          return t.source.append(facts);
        },
      },
    });
    expect(await schedule.tick()).toMatchObject({ status: "failed", reportId: WEEK });
    expect(t.warnings).toEqual([`Could not record the findings report ${WEEK}: ${message}`]);
    expect(await schedule.tick()).toMatchObject({ status: "reported", reportId: WEEK });
    expect(await t.reports()).toHaveLength(1);
    await schedule.close();
  });

  it("a ledger that can't be read is a warning, not a crash, and is retried", async () => {
    const t = await setup();
    let broken = true;
    const source: FindingsSource = {
      append: (facts) => t.source.append(facts),
      ledger: async (query) => {
        if (broken) throw new Error("store busy");
        return t.source.ledger(query);
      },
    };
    const schedule = t.schedule({ source });
    expect(await schedule.tick()).toMatchObject({ status: "failed" });
    broken = false;
    expect(await schedule.tick()).toMatchObject({ status: "reported", reportId: WEEK });
    await schedule.close();
  });

  it("does nothing after close", async () => {
    const t = await setup();
    const schedule = t.schedule();
    await schedule.close();
    expect(await schedule.tick()).toEqual({ status: "stopped" });
    expect(await t.reports()).toHaveLength(0);
  });
});

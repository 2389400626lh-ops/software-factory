import { readFileSync } from "node:fs";
import { type EventEnvelope, type FactoryEvent, validate } from "@agentrail/contracts";
import { composeDomains, engine } from "@agentrail/core";
import { memoryStore } from "@agentrail/workflow";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import {
  accessFor,
  CONTEXT_PREFIX,
  ContextCommandError,
  contextDomain,
  decideRecord,
  defaultMayWrite,
  foldHead,
  normalizeContent,
  type RecordHead,
  recordStream,
  revisionDigest,
} from "../src/index.ts";
import {
  agentOf,
  alice,
  content,
  folded,
  harness,
  play,
  recordKind,
  START,
  steps,
  WEB,
} from "./helpers.ts";

const note = {
  scope: { level: "team" },
  title: "Deploys freeze on Fridays",
  body: "After 14:00.",
} as const;
const STALE = `sha256:${"0".repeat(64)}` as const;

describe("records", () => {
  it("creates, revises under the digest the writer read, and retires", async () => {
    const h = harness();
    const created = await h.service.create(h.by(), {
      recordId: "n_1",
      kind: "note",
      content: note,
    });
    expect(created).toMatchObject({ ok: true, recordId: "n_1" });
    const first = await h.service.get("n_1");
    expect(first).toMatchObject({
      revision: 1,
      status: "active",
      digest: revisionDigest("n_1", "note", note),
    });
    if (!first) throw new Error("expected the record");

    const revised = { ...note, body: "After 14:00, except hotfixes." };
    expect(await h.service.revise(h.by(), "n_1", first.digest, revised)).toMatchObject({
      ok: true,
    });
    // A second writer who read revision 1 is refused, and told what the record is at now.
    const second = await h.service.revise(h.by(), "n_1", first.digest, { ...note, body: "Never." });
    expect(second).toEqual({
      ok: false,
      error: "stale_revision",
      current: revisionDigest("n_1", "note", revised),
    });
    expect(await h.service.get("n_1")).toMatchObject({ revision: 2, content: revised });

    // The same content again changes nothing.
    const current = revisionDigest("n_1", "note", revised);
    expect(await h.service.revise(h.by(), "n_1", current, revised)).toEqual({
      ok: true,
      events: [],
    });
    expect(await h.service.retire(h.by(), "n_1", STALE)).toMatchObject({ error: "stale_revision" });
    expect(await h.service.retire(h.by(), "n_1", current, "Out of date")).toMatchObject({
      ok: true,
    });
    expect(await h.service.get("n_1")).toMatchObject({
      revision: 3,
      status: "retired",
      digest: current,
      retiredReason: "Out of date",
    });
    expect(await h.service.revise(h.by(), "n_1", current, note)).toMatchObject({
      error: "retired",
    });
    expect(await h.service.retire(h.by(), "n_1", current)).toEqual({ ok: true, events: [] });
    expect(await h.service.history("n_1")).toHaveLength(3);
    expect((await h.core.replay()).matches).toBe(true);
  });

  it("refuses a duplicate, an unknown record and content the schema wouldn't take", async () => {
    const h = harness();
    await h.service.create(h.by(), { recordId: "n_1", kind: "note", content: note });
    const create = (c: object, kind = "note", recordId = "n_2") =>
      h.service.create(h.by(), {
        recordId,
        kind: kind as "note",
        content: { ...note, ...c } as never,
      });
    expect(await create({}, "note", "n_1")).toMatchObject({ error: "duplicate" });
    expect(await h.service.revise(h.by(), "n_9", STALE, note)).toMatchObject({
      error: "unknown_record",
    });
    for (const bad of [
      { title: "" },
      { title: "x".repeat(201) },
      { body: "x".repeat(32_769) },
      { tags: ["Upper"] },
      { tags: Array.from({ length: 17 }, (_, i) => `t${i}`) },
      { relations: [{ type: "supersedes", target: "n_2" }] },
      { relations: [{ type: "likes", target: "n_1" }] },
      { scope: { level: "repository", repository: "no-owner" } },
      { scope: { level: "paths", repository: WEB, paths: ["src/{a,b}"] } },
      { scope: { level: "paths", repository: WEB, paths: [] } },
      { runId: "not-a-run" },
    ])
      expect([bad, await create(bad)]).toEqual([
        bad,
        expect.objectContaining({ error: "invalid_record" }),
      ]);
    expect(await create({}, "run_summary")).toMatchObject({ error: "invalid_record" });
    expect(await create({}, "poem")).toMatchObject({ error: "invalid_record" });
    expect(await h.history()).toHaveLength(1);
  });

  it("gives two writes that mean the same thing one digest", () => {
    const a = {
      ...note,
      tags: ["b", "a", "a"],
      relations: [
        { type: "depends_on", target: "x" },
        { type: "blocks", target: "y" },
        { type: "depends_on", target: "x" },
      ],
    } as const;
    const b = {
      ...note,
      tags: ["a", "b"],
      relations: [
        { type: "blocks", target: "y" },
        { type: "depends_on", target: "x" },
      ],
    } as const;
    expect(revisionDigest("n", "note", a as never)).toBe(revisionDigest("n", "note", b as never));
    expect(normalizeContent(a as never)).toEqual(b);
    expect(normalizeContent({ ...note, tags: [], relations: [] })).toEqual(note);
    const paths = (p: string[]) =>
      ({ ...note, scope: { level: "paths", repository: WEB, paths: p } }) as never;
    expect(revisionDigest("n", "note", paths(["b", "a"]))).toBe(
      revisionDigest("n", "note", paths(["a", "b"])),
    );
    expect(revisionDigest("n", "note", note)).not.toBe(revisionDigest("m", "note", note));
    expect(revisionDigest("n", "note", note)).not.toBe(revisionDigest("n", "spec", note));
  });

  it("a revision's digest is its content's: the decider's head always holds the last event's", () => {
    fc.assert(
      fc.property(
        recordKind.chain((kind) =>
          fc.tuple(
            fc.constant(kind),
            fc.array(content(kind, "rec_0"), { minLength: 1, maxLength: 6 }),
          ),
        ),
        ([kind, contents]) => {
          let head: RecordHead | null = null;
          for (const c of contents) {
            const decided: ReturnType<typeof decideRecord> = head
              ? decideRecord(head, {
                  kind: "revise",
                  recordId: "rec_0",
                  expect: head.digest,
                  content: c,
                })
              : decideRecord(head, {
                  kind: "create",
                  recordId: "rec_0",
                  recordKind: kind,
                  content: c,
                });
            if (!decided.ok) throw new Error(decided.error);
            for (const fact of decided.facts) head = foldHead(head, fact as never);
            expect(head?.digest).toBe(revisionDigest("rec_0", kind, c));
            expect(head?.revision).toBeGreaterThanOrEqual(1);
          }
        },
      ),
    );
  });
});

describe("who may write", () => {
  it("lets an agent write notes and summaries of its own run, and nothing else", async () => {
    const h = harness();
    const mine = { ...note, runId: "r_8f2c" };
    const agent = agentOf("r_8f2c");
    expect(
      await h.service.create(h.by(agent), { recordId: "n_1", kind: "note", content: mine }),
    ).toMatchObject({ ok: true });
    expect(
      await h.service.create(h.by(agent), { recordId: "s_1", kind: "run_summary", content: mine }),
    ).toMatchObject({ ok: true });
    for (const refused of [
      await h.service.create(h.by(agent), { recordId: "c_1", kind: "convention", content: mine }),
      await h.service.create(h.by(agent), { recordId: "n_2", kind: "note", content: note }),
      await h.service.create(h.by(agent), {
        recordId: "n_3",
        kind: "note",
        content: { ...note, runId: "r_other" },
      }),
    ])
      expect(refused).toMatchObject({ ok: false, error: "not_allowed" });
    const record = await h.service.get("n_1");
    if (!record) throw new Error("expected the record");
    // Another run's agent can't touch it; its own can.
    expect(
      await h.service.revise(h.by(agentOf("r_other")), "n_1", record.digest, {
        ...mine,
        body: "x",
      }),
    ).toMatchObject({ error: "not_allowed" });
    expect(
      await h.service.revise(h.by(agent), "n_1", record.digest, { ...mine, body: "x" }),
    ).toMatchObject({ ok: true });
    await h.service.create(h.by(alice), { recordId: "c_1", kind: "convention", content: note });
    const convention = await h.service.get("c_1");
    if (!convention) throw new Error("expected the record");
    expect(await h.service.retire(h.by(agent), "c_1", convention.digest)).toMatchObject({
      error: "not_allowed",
    });
    const effector = { kind: "effector", name: "git.push", approvalId: "a_1" } as const;
    expect(await h.service.create(h.by(effector), { kind: "note", content: note })).toMatchObject({
      error: "not_allowed",
    });
    expect(
      defaultMayWrite(
        {
          kind: "reserve",
          reservationId: "r",
          repository: WEB,
          paths: ["a"],
          holder: { kind: "user", id: "bob.dev" },
        },
        alice,
        { contextRecord: null, contextPaths: { leases: [] } },
      ),
    ).toBe(false);
  });

  it("asks the policy it is given, with the proof the edge attached", async () => {
    const asked: unknown[] = [];
    const h = harness({
      mayWrite(command, actor) {
        asked.push([command.kind, command.authenticatedBy, actor]);
        return command.authenticatedBy !== undefined;
      },
    });
    expect(await h.service.create(h.by(), { kind: "note", content: note })).toMatchObject({
      error: "not_allowed",
    });
    const proof = { kind: "owner_socket" };
    expect(
      await h.service.create(
        { ...h.by(), authenticatedBy: proof },
        { kind: "note", content: note },
      ),
    ).toMatchObject({ ok: true });
    expect(asked).toEqual([
      ["create", undefined, alice],
      ["create", proof, alice],
    ]);
  });

  it("names the action a person needs for each command (ADR-0015)", () => {
    const create = (recordKind: "note" | "convention" | "run_summary") =>
      accessFor({ kind: "create", recordId: "x", recordKind, content: note }, null);
    expect(create("note")).toBe("work_items.create");
    expect(create("convention")).toBe("workflows.propose");
    expect(create("run_summary")).toBe("runs.act_any");
    const head: RecordHead = {
      recordId: "x",
      kind: "decision",
      revision: 1,
      digest: STALE,
      status: "active",
    };
    expect(accessFor({ kind: "retire", recordId: "x", expect: STALE }, head)).toBe(
      "workflows.propose",
    );
    expect(
      accessFor(
        { kind: "release", reservationId: "r", repository: WEB, holder: { kind: "user", id: "a" } },
        null,
      ),
    ).toBe("work_items.create");
  });
});

describe("the domain on the engine", () => {
  it("refuses a command sent to another stream, and takes no worker's or peer's word", async () => {
    const h = harness();
    const command = { kind: "create", recordId: "n_1", recordKind: "note", content: note } as const;
    await expect(
      h.core.handle({ key: "k", stream: recordStream("n_2"), actor: alice, body: command }),
    ).rejects.toMatchObject({ code: "wrong_stream" });
    await expect(
      h.core.handle({ key: "k", stream: "run:r_1", actor: alice, body: command }),
    ).rejects.toBeInstanceOf(ContextCommandError);
    const domain = contextDomain();
    expect(
      domain.workerCommand?.({
        key: "k",
        stream: recordStream("n_1"),
        actor: alice,
        body: command,
      }),
    ).toBe(false);
    await h.service.create(h.by(), { recordId: "n_1", kind: "note", content: note });
    const [event] = await h.history();
    expect(domain.acceptsPeer?.(event as EventEnvelope)).toBe(false);
  });

  it("accepts only events whose digest is their content's, in their own stream", async () => {
    const h = harness();
    await h.service.create(h.by(), {
      recordId: "n_1",
      kind: "note",
      content: { ...note, tags: ["a", "b"] },
    });
    const [event] = (await h.history()) as [EventEnvelope & { payload: { content: typeof note } }];
    const { accepts } = contextDomain();
    expect(accepts(event)).toBe(true);
    expect(accepts({ ...event, stream: recordStream("n_2") })).toBe(false);
    expect(accepts({ ...event, stream: "run:r_1" })).toBe(false);
    expect(accepts({ ...event, type: "run.created" })).toBe(false);
    const forged = {
      ...event.payload,
      content: { ...event.payload.content, body: "Something else." },
    };
    expect(accepts({ ...event, payload: forged })).toBe(false);
    // The stored form is the normal form: the same tags in another order are not it.
    const reordered = { ...event.payload, content: { ...event.payload.content, tags: ["b", "a"] } };
    expect(accepts({ ...event, payload: reordered })).toBe(false);
    expect(accepts({ ...event, payload: { ...event.payload, extra: 1 } })).toBe(false);
  });

  it("composes with other domains under its prefix", async () => {
    const other = { projections: {}, decide: () => [], accepts: () => false };
    const store = memoryStore();
    const core = engine(
      store,
      "team",
      composeDomains([
        { prefix: CONTEXT_PREFIX, domain: contextDomain() },
        { prefix: "run:", domain: other },
      ]),
      () => START,
    );
    const body = { kind: "create", recordId: "n_1", recordKind: "note", content: note };
    expect(
      await core.handle({ key: "k1", stream: recordStream("n_1"), actor: alice, body }),
    ).toMatchObject({ ok: true });
    await expect(
      core.handle({ key: "k2", stream: recordStream("n_1"), actor: alice, body }),
    ).rejects.toMatchObject({ code: "duplicate" });
    expect((await core.projections(recordStream("n_1"))).contextRecord).toMatchObject({
      recordId: "n_1",
      revision: 1,
    });
    expect((await core.replay()).matches).toBe(true);
  });

  it("replays: the stored projections are what the history folds to, after any history", async () => {
    await fc.assert(
      fc.asyncProperty(steps, async (list) => {
        const h = harness();
        await play(h, list);
        expect((await h.core.replay()).matches).toBe(true);
        for (const event of await h.history()) expect(validate("Event", event).ok).toBe(true);
      }),
      { numRuns: 40 },
    );
  });
});

describe("the example history", () => {
  const file = new URL("../../../examples/events/context.yaml", import.meta.url);
  const events = parseAllDocuments(readFileSync(file, "utf8")).map(
    (d) => d.toJS() as EventEnvelope,
  );

  it("holds every context event type, each valid and one the domain accepts", () => {
    const { accepts } = contextDomain();
    for (const event of events) {
      expect(validate("Event", event).ok).toBe(true);
      expect(accepts(event)).toBe(true);
    }
    const types = new Set(events.map((e) => e.type));
    const catalog = [
      "context.record_created",
      "context.record_revised",
      "context.record_retired",
      "context.paths_reserved",
      "context.reservation_renewed",
      "context.reservation_released",
      "context.reservation_expired",
    ] satisfies FactoryEvent["type"][];
    expect([...types].sort()).toEqual([...catalog].sort());
  });

  it("folds to the records and reservations it tells of", () => {
    const view = folded(events).view();
    expect(view.records().map((r) => [r.id, r.revision, r.status])).toEqual([
      ["conv_money_cents", 1, "active"],
      ["dec_ledger_sqlite", 2, "retired"],
      ["dec_ledger_postgres", 2, "active"],
      ["sum_r_8f2c", 1, "active"],
    ]);
    expect(view.get("dec_ledger_sqlite")?.supersededBy).toEqual(["dec_ledger_postgres"]);
    const end = Date.parse(events.at(-1)?.occurredAt ?? "");
    expect(view.reservations({ now: end })).toEqual([]);
    // Before the release, the billing reservation was still held; the docs one had expired.
    const before = folded(events).at(events.length - 1);
    if (!before.ok) throw new Error("expected the position");
    expect(before.view.reservations({ now: end }).map((r) => r.id)).toEqual(["rsv_r8f2c_billing"]);
  });
});

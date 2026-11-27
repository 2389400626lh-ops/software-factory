import type { EventEnvelope } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { assemblePack, contextModel, isContextEvent, revisionDigest } from "../src/index.ts";
import { folded, harness, play, snapshot, steps, WEB } from "./helpers.ts";

const note = (title: string, extra: object = {}) =>
  ({ scope: { level: "team" }, title, body: `${title}.`, ...extra }) as never;

/** An event of another node and stream: the model only learns where it sits. */
function foreign(node: string, seq: number): EventEnvelope {
  return {
    id: `${node}:${seq}`,
    node,
    seq,
    hlc: `${String(seq).padStart(16, "0")}-0000000000-${node}`,
    type: "stage.started",
    typeVersion: 1,
    stream: "run:r_8f2c",
    actor: { kind: "system", component: "scheduler" },
    occurredAt: "2026-11-27T09:00:00.000Z",
    payload: {},
  };
}

describe("replay", () => {
  it("a model folded from the history again is the model kept while it was written", async () => {
    await fc.assert(
      fc.asyncProperty(steps, async (list) => {
        const h = harness();
        await play(h, list);
        const live = await h.service.view();
        const again = folded(await h.history()).view();
        expect(snapshot(again, h.clock.now)).toEqual(snapshot(live, h.clock.now));
        expect(again.position).toBe((await h.history()).length);
      }),
      { numRuns: 40 },
    );
  });

  it("folds an event once, however often it is given", async () => {
    const h = harness();
    await h.service.create(h.by(), { recordId: "n_1", kind: "note", content: note("One") });
    const events = await h.history();
    const model = contextModel();
    expect(events.map((e) => model.apply(e))).toEqual([true]);
    expect(events.map((e) => model.apply(e))).toEqual([false]);
    expect(model.head()).toEqual({ position: 1, event: "team:1" });
    expect(model.view().history("n_1")).toHaveLength(1);
  });
});

describe("point-in-time reads", () => {
  it("as of any position, a view is what folding the log up to there gives", async () => {
    await fc.assert(
      fc.asyncProperty(steps, async (list) => {
        const h = harness();
        await play(h, list);
        const events = await h.history();
        const model = folded(events);
        for (let k = 0; k <= events.length; k++) {
          const now = Date.parse(events[Math.max(k - 1, 0)]?.occurredAt ?? "2026-11-27T09:00:00Z");
          const expected = snapshot(folded(events.slice(0, k)).view(), now);
          const byPosition = model.at(k);
          if (!byPosition.ok) throw new Error(`position ${k} should be known`);
          expect(snapshot(byPosition.view, now)).toEqual(expected);
          const id = events[k - 1]?.id;
          if (id === undefined) continue;
          const byEvent = model.at(id);
          if (!byEvent.ok) throw new Error(`event ${id} should be known`);
          expect(snapshot(byEvent.view, now)).toEqual(expected);
        }
      }),
      { numRuns: 30 },
    );
  });

  it("finds the position of any event of the log, whatever its node and stream", async () => {
    await fc.assert(
      fc.asyncProperty(
        steps,
        fc.array(fc.tuple(fc.nat(40), fc.constantFrom("w1", "w2")), { maxLength: 20 }),
        async (list, inserts) => {
          const h = harness();
          await play(h, list);
          // Other nodes' events, put anywhere in the log.
          const log: EventEnvelope[] = [...(await h.history())];
          const seqs = { w1: 0, w2: 0 };
          for (const [at, node] of inserts) log.splice(at % (log.length + 1), 0, foreign(node, 0));
          const numbered = log.map((e) =>
            e.node === "team" ? e : foreign(e.node, ++seqs[e.node as "w1"]),
          );
          const model = folded(numbered);
          let position = 0;
          for (const event of numbered) {
            if (isContextEvent(event)) position++;
            expect(model.positionOf(event.id)).toBe(position);
          }
          expect(model.positionOf("w1:999")).toBeUndefined();
          expect(model.positionOf("w9:1")).toBeUndefined();
        },
      ),
      { numRuns: 30 },
    );
  });

  it("refuses a position the model hasn't read, and anything that isn't one", async () => {
    const h = harness();
    await h.service.create(h.by(), { recordId: "n_1", kind: "note", content: note("One") });
    for (const asOf of [2, -1, 0.5, Number.NaN, "team:2", "nobody:1", "not an id"] as never[])
      expect(await h.service.at(asOf)).toEqual({ ok: false, error: "unknown_position" });
    const start = await h.service.at(0);
    expect(start.ok && start.view.records()).toEqual([]);
    expect(start.ok && start.view.event).toBeUndefined();
  });

  it("a view taken earlier doesn't change when the log moves on", async () => {
    const h = harness();
    const first = await h.service.create(h.by(), {
      recordId: "n_1",
      kind: "note",
      content: note("One"),
    });
    const then = await h.service.view();
    const before = snapshot(then, h.clock.now);
    const record = then.get("n_1");
    await h.service.revise(h.by(), "n_1", record?.digest as never, note("One, revised"));
    await h.service.create(h.by(), {
      recordId: "n_2",
      kind: "note",
      content: note("Two", { relations: [{ type: "supersedes", target: "n_1" }] }),
    });
    await h.service.reserve(h.by(), {
      repository: WEB,
      paths: ["src"],
      holder: { kind: "run", runId: "r_a" },
    });
    expect(snapshot(then, h.clock.now)).toEqual(before);
    expect((await h.service.view()).get("n_1")).toMatchObject({
      revision: 2,
      supersededBy: ["n_2"],
    });
    // The same read by the event the first write returned.
    const asOf = await h.service.at((first.ok && first.events[0]) as never);
    expect(asOf.ok && snapshot(asOf.view, h.clock.now)).toEqual(before);
  });

  it("reads one revision by its number, and a record's history up to the view", async () => {
    const h = harness();
    await h.service.create(h.by(), { recordId: "n_1", kind: "note", content: note("One") });
    const one = await h.service.get("n_1");
    await h.service.revise(h.by(), "n_1", one?.digest as never, note("Two"));
    const view = await h.service.view();
    expect(view.revision("n_1", 1)).toMatchObject({
      revision: 1,
      content: { title: "One" },
      digest: one?.digest,
    });
    expect(view.revision("n_1", 2)?.content.title).toBe("Two");
    expect(view.revision("n_1", 3)).toBeUndefined();
    expect(view.history("n_1").map((r) => [r.revision, r.position, r.event, r.by])).toEqual([
      [1, 1, "team:1", { kind: "user", id: "alice.chen" }],
      [2, 2, "team:2", { kind: "user", id: "alice.chen" }],
    ]);
    const past = await h.service.at(1);
    expect(past.ok && past.view.revision("n_1", 2)).toBeUndefined();
    expect(past.ok && past.view.history("n_1")).toHaveLength(1);
    expect(past.ok && past.view.count()).toBe(1);
  });
});

describe("relations", () => {
  it("reads a record's relations both ways, and names what supersedes it", async () => {
    const h = harness();
    const create = (id: string, relations: object[] = []) =>
      h.service.create(h.by(), {
        recordId: id,
        kind: "decision",
        content: note(id, { relations }),
      });
    await create("a");
    await create("b", [
      { type: "supersedes", target: "a" },
      { type: "depends_on", target: "missing" },
    ]);
    await create("c", [{ type: "blocks", target: "b" }]);
    let view = await h.service.view();
    expect(view.outgoing("b")).toEqual([
      { type: "depends_on", from: "b", to: "missing" },
      { type: "supersedes", from: "b", to: "a" },
    ]);
    expect(view.incoming("b")).toEqual([{ type: "blocks", from: "c", to: "b" }]);
    expect(view.incoming("missing")).toEqual([{ type: "depends_on", from: "b", to: "missing" }]);
    expect(view.get("a")?.supersededBy).toEqual(["b"]);
    expect(view.get("b")?.supersededBy).toEqual([]);

    // Retiring the replacement restores what it replaced; as of before, it is still replaced.
    const at = view.position;
    await h.service.retire(h.by(), "b", view.get("b")?.digest as never);
    view = await h.service.view();
    expect(view.get("a")?.supersededBy).toEqual([]);
    expect(view.incoming("a")).toEqual([]);
    const before = await h.service.at(at);
    expect(before.ok && before.view.get("a")?.supersededBy).toEqual(["b"]);
  });
});

describe("what a read returns", () => {
  /** Tries a change; a frozen value refuses it, which is what this asks for. */
  const attempt = (change: () => unknown) => {
    try {
      change();
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  };

  it("can't change the model: a later read, a pack and a digest match a fresh replay", async () => {
    const h = harness();
    await h.service.create(h.by(), {
      recordId: "n_1",
      kind: "note",
      content: note("Ledger rows carry the tenant", {
        scope: { level: "paths", repository: WEB, paths: ["billing/**"] },
        tags: ["billing"],
        relations: [{ type: "depends_on", target: "n_0" }],
      }),
    });
    await h.service.create(h.by(), {
      recordId: "n_2",
      kind: "note",
      content: note("Ledger rows, again", { relations: [{ type: "supersedes", target: "n_1" }] }),
    });
    await h.service.reserve(h.by(), {
      reservationId: "rsv_1",
      repository: WEB,
      paths: ["billing"],
      holder: { kind: "run", runId: "r_a" },
    });
    const request = { budget: { tokens: 4000 }, repository: WEB, seeds: ["n_1", "n_2"] };
    const position = (await h.service.head()).position;

    // A reader changes everything it was handed, at every depth.
    const view = await h.service.view();
    for (const record of [view.get("n_1"), view.revision("n_1", 1), ...view.records()]) {
      if (!record) throw new Error("expected the record");
      const { content } = record;
      attempt(() => {
        content.title = "Changed by a reader";
      });
      attempt(() => {
        content.body = "Changed.";
      });
      attempt(() => content.tags?.push("changed"));
      attempt(() => content.relations?.splice(0));
      attempt(() => {
        if (content.scope.level === "paths") content.scope.paths.push("auth/**");
      });
      attempt(() => {
        (content.scope as { level: string }).level = "team";
      });
      attempt(() => record.supersededBy.splice(0));
      attempt(() => {
        (record.written.by as { id: string }).id = "mallory";
      });
      attempt(() => {
        (record.created.by as { id: string }).id = "mallory";
      });
    }
    for (const edge of view.incoming("n_1"))
      attempt(() => {
        edge.from = "changed";
      });
    for (const r of view.reservations({ now: h.clock.now })) {
      attempt(() => r.paths.push("auth/**"));
      attempt(() => {
        (r.holder as { runId: string }).runId = "r_z";
      });
      attempt(() => {
        r.acquired.position = 99;
      });
    }
    const page = await h.service.search({ include: { superseded: true } });
    for (const hit of page.ok ? page.hits : []) {
      attempt(() => hit.record.tags.push("changed"));
      attempt(() => hit.record.supersededBy.push("changed"));
      attempt(() => {
        if (hit.record.scope.level === "paths") hit.record.scope.paths.push("auth/**");
      });
    }
    const packed = await h.service.pack(request);
    for (const item of packed.ok ? packed.pack.items : [])
      attempt(() => {
        (item.by as { id: string }).id = "mallory";
      });

    // Folding the same log again says what the reads should say.
    const fresh = folded(await h.history()).at(position);
    if (!fresh.ok) throw new Error("expected the position");
    const later = await h.service.view();
    expect(later.position).toBe(position);
    expect(snapshot(later, h.clock.now)).toEqual(snapshot(fresh.view, h.clock.now));
    const again = await h.service.pack(request);
    expect(again).toEqual(assemblePack(fresh.view, request));
    const record = await h.service.get("n_1");
    expect(record?.content.title).toBe("Ledger rows carry the tenant");
    expect(record?.supersededBy).toEqual(["n_2"]);
    expect(record && revisionDigest(record.id, record.kind, record.content)).toBe(record?.digest);
    expect((await h.service.reservations())[0]?.paths).toEqual(["billing"]);
  });
});

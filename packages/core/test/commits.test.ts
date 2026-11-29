// The commit journal (ADR-0013): one commit per transaction after the log's `start`, one chain
// checked on ingest; receipts read before the fence; a replica that never writes; pages of whole
// commits, with a stub for one too large to travel in a page.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  chained,
  engine,
  genesis,
  type LogCommit,
  PromotedStore,
  requestDigest,
  tick,
} from "../src/index.ts";
import {
  add,
  authority,
  coordinator,
  log,
  MINI,
  type Note,
  notes,
  pendingKeys,
  replica,
  sync,
  withPair,
} from "./notes.ts";
import { backends, withStores } from "./stores.ts";

const shape = (c: LogCommit) => [
  `${c.writer}:${c.seq}`,
  c.events.map((e) => e.type),
  (c.receipts ?? []).map((r) => r.key),
  (c.queue ?? []).map((q) =>
    q.op === "enqueue" ? `enqueue ${q.row.kind} ${q.row.key}` : `${q.op} ${q.kind} ${q.key}`,
  ),
];
const nothing = (key: string) => ({ ...add(key, ""), body: { op: "nothing" } as Note });
const ZERO = { events: 0, receipts: 0, rows: 0 };
const TIMEOUT = 30_000;

for (const backend of backends)
  describe(`commits on ${backend}`, () => {
    it(
      "starts the log once, then records each transaction as one commit: its events, receipt and queue changes",
      () =>
        withStores(backend, async (open) => {
          const store = await open();
          try {
            let now = 100;
            const app = coordinator(store, () => now);
            expect(await app.baseline()).toEqual(ZERO);
            await app.handle(add("k1", "hello"));
            await app.handle(nothing("k2"));
            expect((await app.dispatch(async () => ({ posted: true }))).status).toBe("recorded");
            await app.handle(add("k3", "again"));
            // A receiver that found nothing: the row is settled, and no event records it.
            expect((await app.dispatch(async () => null)).status).toBe("recorded");
            now = 1000;
            expect(await app.fireTimer()).toBe(true);
            expect(await app.fireTimer()).toBe(true);
            const commits = await log(app);
            expect(commits[0]?.authority).toEqual({
              kind: "start",
              authority: authority("writer"),
              baseline: ZERO,
            });
            expect(commits.filter((c) => c.authority || c.legacy).length).toBe(1);
            expect(commits.map(shape)).toEqual([
              ["writer:1", [], [], []],
              [
                "writer:2",
                ["note.added"],
                ["k1"],
                ["enqueue effect post-writer:1", "enqueue timer remind-writer:1"],
              ],
              ["writer:3", [], ["k2"], []],
              ["writer:4", [], [], ["attempt effect post-writer:1"]],
              ["writer:5", ["note.result"], [], ["finish effect post-writer:1"]],
              [
                "writer:6",
                ["note.added"],
                ["k3"],
                ["enqueue effect post-writer:3", "enqueue timer remind-writer:3"],
              ],
              ["writer:7", [], [], ["attempt effect post-writer:3"]],
              ["writer:8", [], [], ["finish effect post-writer:3"]],
              ["writer:9", ["note.reminded"], [], ["finish timer remind-writer:1"]],
              ["writer:10", ["note.reminded"], [], ["finish timer remind-writer:3"]],
            ]);
            // Each commit chains to the one before it, exactly as the contract's rule says.
            let previous = genesis("writer");
            for (const commit of commits) {
              const { chain, ...body } = commit;
              expect(chained(previous, body).commit.chain).toBe(chain);
              previous = chain;
            }
            // A commit's clock is its last event's; one with no event still moves the clock on.
            const clocks = commits.map((c) => c.hlc);
            expect(clocks).toEqual([...clocks].sort());
            expect(new Set(clocks).size).toBe(clocks.length);
            for (const commit of commits)
              if (commit.events.length) expect(commit.hlc).toBe(commit.events.at(-1)?.hlc);
            expect(commits.flatMap((c) => c.events)).toEqual(await app.history());
            const head = await app.head();
            expect(head).toEqual({ writer: "writer", seq: 10, chain: previous });

            // What changes nothing records nothing, and a restart doesn't start the log again.
            await app.handle(add("k1", "hello"));
            await app.projections("board");
            expect((await app.dispatch(async () => null)).status).toBe("idle");
            expect(await app.fireTimer()).toBe(false);
            expect(await app.leases.claim("board", "w", 10)).toMatchObject({ ok: true });
            expect(await coordinator(store, () => now).head()).toEqual(head);
          } finally {
            await store.close();
          }
        }),
      TIMEOUT,
    );

    it("two engines: a replica that ingests every commit holds the same projections, receipts, pending queue rows and attempts", async () => {
      const op = fc.oneof(
        fc.record({
          t: fc.constant("add"),
          text: fc.string({ maxLength: 12 }),
          side: fc.boolean(),
        }),
        fc.record({ t: fc.constant("nothing") }),
        fc.record({
          t: fc.constant("deliver"),
          how: fc.constantFrom("ok", "null", "throw", "nan"),
        }),
        fc.record({ t: fc.constant("timer") }),
        fc.record({ t: fc.constant("tick"), ms: fc.integer({ min: 0, max: 600 }) }),
        fc.record({
          t: fc.constant("sync"),
          limit: fc.integer({ min: 1, max: 4 }),
          // Small pages: many commits are larger and travel as stubs.
          maxBytes: fc.integer({ min: 1, max: 2000 }),
        }),
      );
      await fc.assert(
        fc.asyncProperty(fc.array(op, { maxLength: 30 }), (ops) =>
          withPair(backend, async (storeA, storeB) => {
            let now = 100;
            const a = coordinator(storeA, () => now);
            const b = await replica(storeB, () => now);
            const keys: string[] = [];
            for (const [i, o] of ops.entries()) {
              if (o.t === "add" || o.t === "nothing") {
                const key = `k${i}`;
                keys.push(key);
                const stream = "side" in o && o.side ? "side" : "board";
                const command = o.t === "add" ? add(key, o.text, { stream }) : nothing(key);
                expect((await a.handle(command)).ok).toBe(true);
              } else if (o.t === "deliver") {
                await a.dispatch(async () => {
                  if (o.how === "throw") throw new Error("offline");
                  return o.how === "ok" ? { ok: i } : o.how === "null" ? null : Number.NaN;
                }, 10);
              } else if (o.t === "timer") await a.fireTimer();
              else if (o.t === "tick") now += o.ms;
              else await sync(a, b, o);
            }
            await sync(a, b);
            expect(await b.head()).toEqual(await a.head());
            expect(await b.baseline()).toEqual(ZERO);
            expect(await b.history()).toEqual(await a.history());
            for (const stream of ["board", "side"])
              expect(await b.projections(stream)).toEqual(await a.projections(stream));
            expect((await b.replay()).matches).toBe(true);
            for (const key of keys) expect(await b.receipt(key)).toEqual(await a.receipt(key));
            const rows = (await log(a)).flatMap((c) =>
              (c.queue ?? []).flatMap((q) =>
                q.op === "enqueue" && q.row.kind === "effect" ? [q.row.key] : [],
              ),
            );
            for (const key of rows) expect(await b.attempts(key)).toEqual(await a.attempts(key));
            const pending = await pendingKeys(storeA);
            expect(await pendingKeys(storeB)).toEqual(pending);
            // The replica's queues are dormant: asking it to run them changes nothing.
            now += 100_000;
            expect(await b.fireTimer()).toBe(false);
            expect(await b.dispatch(async () => null)).toEqual({
              status: "idle",
              refused: "not-authority",
            });
            expect(await pendingKeys(storeB)).toEqual(pending);
            expect(await sync(a, b)).toBe(0);
          }),
        ),
        { numRuns: backend === "sqlite" ? 40 : 6 },
      );
    }, 180_000);

    it(
      "checks every commit on ingest: a changed byte, a gap, a fork, another writer and a wrong baseline are refused whole",
      () =>
        withPair(backend, async (storeA, storeB) => {
          const a = coordinator(storeA, () => 100);
          const b = await replica(storeB, () => 100);
          await a.handle(add("k1", "hello"));
          await a.handle(add("k2", "world"));
          await a.dispatch(async () => null);
          const [start, first, second, ...rest] = (await log(a)) as [
            LogCommit,
            LogCommit,
            LogCommit,
            ...LogCommit[],
          ];
          const untouched = async (commits: number, events: number) => {
            expect((await b.head())?.seq).toBe(commits === 0 ? undefined : commits);
            expect((await b.history()).length).toBe(events);
          };
          const refused = (error: string) => ({ ok: false, error });

          // Before `start` is held, nothing else is this log's next commit.
          expect(await b.ingestCommit(first, "mini")).toEqual(refused("sequence-gap"));
          expect(await b.ingestCommit(start, "laptop")).toEqual(refused("not-followed"));
          expect(await b.ingestCommit({ ...start, writer: "other" }, "mini")).toEqual(
            refused("not-followed"),
          );
          expect(await b.ingestCommit({ ...start, extra: 1 }, "mini")).toEqual(
            refused("invalid-commit"),
          );
          expect(await b.ingestCommit("commit", "mini")).toEqual(refused("invalid-commit"));
          // A `start` that claims a baseline the legacy commits before it didn't carry.
          const { chain: _s, ...opening } = start;
          const inflated = chained(genesis("writer"), {
            ...opening,
            authority: {
              kind: "start",
              authority: authority("writer"),
              baseline: { events: 1, receipts: 0, rows: 0 },
            },
          }).commit;
          expect(await b.ingestCommit(inflated, "mini")).toEqual(refused("baseline-mismatch"));
          expect(await b.baseline()).toBeUndefined();
          await untouched(0, 0);
          expect(await b.ingestCommit(start, "mini")).toEqual({ ok: true, inserted: true });
          expect(await b.baseline()).toEqual(ZERO);

          const tampered = structuredClone(first);
          (tampered.events[0] as { payload: { text: string } }).payload.text = "hellp";
          expect(await b.ingestCommit(tampered, "mini")).toEqual(refused("chain-mismatch"));
          expect(await b.ingestCommit(second, "mini")).toEqual(refused("sequence-gap"));
          // A second `start`, however well chained, is not this log's next commit.
          const again = chained(start.chain, { ...opening, seq: 2 }).commit;
          expect(await b.ingestCommit(again, "mini")).toEqual(refused("invalid-commit"));
          await untouched(1, 0);

          expect(await b.ingestCommit(first, "mini")).toEqual({ ok: true, inserted: true });
          expect(await b.ingestCommit(first, "mini")).toEqual({ ok: true, inserted: false });
          // The same reference with other content: a fork, however well it is chained.
          const { chain: _chain, ...body } = first;
          const forged = chained(start.chain, { ...body, receipts: [] }).commit;
          expect(await b.ingestCommit(forged, "mini")).toEqual(refused("chain-mismatch"));
          // The next commit, chained to something other than what this log holds.
          const { chain: _c, ...next } = second;
          expect(await b.ingestCommit(chained(start.chain, next).commit, "mini")).toEqual(
            refused("chain-mismatch"),
          );
          await untouched(2, 1);

          // Well chained, but its second event skips a sequence number: none of it is kept.
          const event = second.events[0] as LogCommit["events"][number];
          const skipped = { ...event, seq: 9, id: "writer:9" as const };
          const base = { writer: "writer", seq: 3, hlc: event.hlc };
          const split = chained(first.chain, { ...base, events: [event, skipped] }).commit;
          expect(await b.ingestCommit(split, "mini")).toEqual(refused("sequence-gap"));
          // Well chained, but it settles a queue row this log doesn't hold pending.
          const settles = chained(first.chain, {
            ...base,
            events: [event],
            queue: [{ op: "finish", kind: "effect", key: "never-enqueued" }],
          }).commit;
          expect(await b.ingestCommit(settles, "mini")).toEqual(refused("invalid-commit"));
          // Well chained, but it records a second attempt of a row that has had none.
          const attempt = { n: 2, incarnation: "elsewhere", at: 100 };
          const early = chained(first.chain, {
            ...base,
            events: [event],
            queue: [{ op: "attempt", kind: "effect", key: "post-writer:1", attempt, due: 200 }],
          }).commit;
          expect(await b.ingestCommit(early, "mini")).toEqual(refused("invalid-commit"));
          await untouched(2, 1);
          expect((await b.projections("board")).notes).toEqual(["hello"]);
          expect(await b.attempts("post-writer:1")).toEqual([]);

          for (const commit of [second, ...rest])
            expect(await b.ingestCommit(commit, "mini")).toEqual({ ok: true, inserted: true });
          expect(await b.head()).toEqual(await a.head());
          expect(await b.attempts("post-writer:1")).toEqual(await a.attempts("post-writer:1"));
        }),
      TIMEOUT,
    );

    it(
      "refuses a commit over the limit before anything is written",
      () =>
        withStores(backend, async (open) => {
          const store = await open();
          try {
            const app = coordinator(store, () => 100, { maxCommitBytes: 1500 });
            const head = await app.head();
            expect(head?.seq).toBe(1);
            expect(await app.handle(add("big", "x".repeat(4000)))).toEqual({
              ok: false,
              error: "too-large",
            });
            expect(await app.history()).toEqual([]);
            expect(await app.head()).toEqual(head);
            expect(await app.receipt("big")).toBeUndefined();
            expect(await pendingKeys(store)).toEqual([]);
            expect((await app.projections("board")).notes).toEqual([]);
            // The key was not spent, and a result too large for a commit is one the log can't
            // carry.
            expect(await app.handle(add("big", "small"))).toEqual({ ok: true, ids: ["writer:1"] });
            expect(await app.dispatch(async () => "y".repeat(5000))).toEqual({
              status: "invalid-result",
              key: "post-writer:1",
            });
            expect((await app.history()).length).toBe(1);
          } finally {
            await store.close();
          }
        }),
      TIMEOUT,
    );

    it(
      "holds a commit six minutes ahead (clock-skew, retryAt); a coordinator six minutes ahead of its own clock stops writing (clock-ahead)",
      () =>
        withPair(backend, async (storeA, storeB) => {
          const begin = 10_000_000;
          let nowA = begin + 360_000;
          let nowB = begin;
          const a = coordinator(storeA, () => nowA);
          const b = await replica(storeB, () => nowB);
          await a.handle(add("k1", "early"));
          const [start, commit] = await log(a);
          expect(await b.ingestCommit(start, "mini")).toEqual({
            ok: false,
            error: "clock-skew",
            retryAt: begin + 60_000,
          });
          expect(await b.head()).toBeUndefined();
          nowB = begin + 60_000;
          expect(await b.ingestCommit(start, "mini")).toEqual({ ok: true, inserted: true });
          expect(await b.ingestCommit(commit, "mini")).toEqual({ ok: true, inserted: true });

          // The coordinator's clock is corrected: its HLC is now six minutes ahead of it.
          nowA = begin;
          expect(await a.handle(add("k2", "late"))).toEqual({ ok: false, error: "clock-ahead" });
          expect(await a.dispatch(async () => null)).toEqual({
            status: "idle",
            refused: "clock-ahead",
          });
          expect(await a.fireTimer()).toBe(false);
          expect((await a.history()).length).toBe(1);
          // A retry of what was already decided is still answered.
          expect(await a.handle(add("k1", "early"))).toEqual({ ok: true, ids: ["writer:1"] });
          nowA = begin + 60_000;
          expect((await a.handle(add("k2", "late"))).ok).toBe(true);
          expect(await sync(a, b)).toBe(1);
          // Solo mode has no replica to protect: it writes on, as Phase 1 did. (On its own
          // store: an engine under no identity doesn't write a team's.)
          await withStores(backend, async (open) => {
            const store = await open();
            try {
              let now = begin + 360_000;
              const solo = engine(store, "writer", notes, () => now);
              expect((await solo.handle(add("k1", "early"))).ok).toBe(true);
              now = begin;
              expect((await solo.handle(add("k2", "solo"))).ok).toBe(true);
            } finally {
              await store.close();
            }
          });
        }),
      TIMEOUT,
    );

    it(
      "answers an identical command from its receipt after the lease ended; a different one is a key conflict",
      () =>
        withStores(backend, async (open) => {
          const store = await open();
          try {
            let now = 100;
            const app = coordinator(store, () => now);
            const claimed = await app.leases.claim("board", "w1", 50);
            if (!claimed.ok) throw new Error("claim failed");
            const report = add("report", "done");
            const first = await app.handleWorker(report, claimed.lease);
            expect(first).toEqual({ ok: true, ids: ["writer:1"] });

            now = 1000;
            expect(await app.handleWorker(add("fresh", "late"), claimed.lease)).toEqual({
              ok: false,
              error: "stale-fence",
            });
            expect(await app.handleWorker(report, claimed.lease)).toEqual(first);
            // Superseded by another worker's lease: still its first answer.
            const next = await app.leases.claim("board", "w2", 500);
            if (!next.ok) throw new Error("reclaim failed");
            expect(await app.handleWorker(report, claimed.lease)).toEqual(first);
            expect(await app.handleWorker(add("report", "changed"), claimed.lease)).toEqual({
              ok: false,
              error: "key-conflict",
            });
            // Another worker, with a live lease, may not take the answer under that key.
            expect(await app.handleWorker(report, next.lease)).toEqual({
              ok: false,
              error: "key-conflict",
            });
            expect(await app.receipt("report")).toEqual({
              key: "report",
              digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
              actor: { kind: "user", id: "test-user" },
              worker: "w1",
              events: ["writer:1"],
            });

            // A report is enriched before it is decided. The receipt keeps the request's digest
            // too, so the same request gets its first answer whatever it is built into now.
            const request = { digest: requestDigest({ worker: "w2", report: { attempt: 3 } }) };
            const other = { digest: requestDigest({ worker: "w2", report: { attempt: 4 } }) };
            const enriched = await app.handleWorker(add("r2", "head abc"), next.lease, request);
            expect(enriched).toEqual({ ok: true, ids: ["writer:2"] });
            now = 5000;
            expect(await app.handleWorker(add("r2", "head unknown"), next.lease, request)).toEqual(
              enriched,
            );
            expect(await app.handleWorker(add("r2", "head abc"), next.lease, other)).toEqual({
              ok: false,
              error: "key-conflict",
            });
            // Without a request, the command decides.
            expect(await app.handleWorker(add("r2", "head abc"), next.lease)).toEqual(enriched);
            expect(await app.handleWorker(add("r2", "head unknown"), next.lease)).toEqual({
              ok: false,
              error: "key-conflict",
            });
            expect(await app.receipt("r2")).toMatchObject({ request: request.digest });
            expect((await app.receipt("r2"))?.digest).not.toBe(request.digest);

            // The coordinator's own command has no worker: a worker needs its lease to ask.
            expect((await app.handle(add("own", "note"))).ok).toBe(true);
            expect(await app.handleWorker(add("own", "note"), next.lease)).toEqual({
              ok: false,
              error: "stale-fence",
            });
            const live = await app.leases.claim("board", "w3", 500);
            if (!live.ok) throw new Error("claim failed");
            expect(await app.handleWorker(add("own", "note"), live.lease)).toEqual({
              ok: true,
              ids: ["writer:3"],
            });
            expect((await app.history()).length).toBe(3);
          } finally {
            await store.close();
          }
        }),
      TIMEOUT,
    );

    it(
      "gates: a replica takes no command, fires no timer, dispatches nothing and grants no lease",
      () =>
        withPair(backend, async (storeA, storeB) => {
          let now = 100;
          const a = coordinator(storeA, () => now);
          const b = await replica(storeB, () => now);
          await a.handle(add("k1", "hello"));
          const fence = await a.leases.claim("board", "w1", 60_000);
          if (!fence.ok) throw new Error("claim failed");
          await sync(a, b);
          now = 5000;

          const refused = { ok: false, error: "not-authority" };
          expect(await b.handle(add("k2", "mine"))).toEqual(refused);
          expect(await b.handleWorker(add("k2", "mine"), fence.lease)).toEqual(refused);
          expect(await b.fireTimer()).toBe(false);
          expect(await b.dispatch(async () => null)).toEqual({
            status: "idle",
            refused: "not-authority",
          });
          expect(await b.leases.claim("board", "w1", 10)).toEqual(refused);
          expect(await b.leases.renew(fence.lease, 10)).toEqual(refused);
          expect(await b.history()).toEqual(await a.history());
          // Any node that holds a commit answers a retry of what it decided.
          expect(await b.handle(add("k1", "hello"))).toEqual({ ok: true, ids: ["writer:1"] });
          const [event] = await a.history();
          expect(await b.ingest(event, "writer")).toEqual({ ok: true, inserted: false });
          expect(await b.ingest({ ...event, node: "x", id: "x:1" }, "x")).toEqual({
            ok: false,
            error: "invalid-event",
          });

          expect(await a.authority()).toEqual({
            state: "coordinator",
            authority: authority("writer"),
          });
          expect(await b.authority()).toEqual({ state: "replica", following: authority("writer") });
          // A replica follows one coordinator, for good: the same writer and key pass.
          expect(await b.follow(authority("writer"))).toEqual({ ok: true, epoch: 1 });
          for (const other of [{ coordinator: "other" }, { key: "another-key" }, { writer: "w2" }])
            expect(await b.follow({ ...authority("writer"), ...other })).toEqual({
              ok: false,
              error: "conflict",
            });
          expect(await b.follow({ epoch: 1 })).toEqual({ ok: false, error: "invalid-authority" });

          // A coordinator's store is never a copy of another's.
          const [start] = await log(a);
          expect(await a.ingestCommit(start, "mini")).toEqual({
            ok: false,
            error: "invalid-commit",
          });
          expect(await a.follow(authority("writer"))).toEqual({ ok: false, error: "not-replica" });
          // The store copied to another machine and started there: a second writer, refused.
          const copy = engine(storeA, "writer", notes, () => now, {
            identity: { coordinator: "laptop", key: "test-key-laptop" },
          });
          expect(await copy.handle(add("k3", "elsewhere"))).toEqual(refused);
          expect(await copy.leases.claim("side", "w", 10)).toEqual(refused);
          expect(await copy.authority()).toEqual({ state: "replica" });
          // A replica engine opened on a coordinator's store writes nothing either.
          const lost = engine(storeA, "copy", notes, () => now, { role: "replica" });
          expect(await lost.handle(add("k3", "elsewhere"))).toEqual(refused);
          expect(await lost.follow(authority("writer"))).toEqual({
            ok: false,
            error: "not-replica",
          });

          // The solo entry point on a copy of the team's store names no identity at all. The
          // store is bound, so it writes nothing either: no command, effect, timer or lease.
          const before = (await a.history()).length;
          const unnamed = engine(storeA, "local", notes, () => now);
          expect(await unnamed.handle(add("k3", "elsewhere"))).toEqual(refused);
          expect(await unnamed.dispatch(async () => null)).toEqual({
            status: "idle",
            refused: "not-authority",
          });
          expect(await unnamed.fireTimer()).toBe(false);
          expect(await unnamed.leases.claim("side", "w", 10)).toEqual(refused);
          expect(await unnamed.authority()).toEqual({ state: "replica" });
          expect((await a.history()).length).toBe(before);

          // Phase 1 runs a second engine of the same process on the store, under its own node
          // id. In team mode it is given the coordinator's identity, like the first. Its events
          // ride in the store's one chain; no commit has another writer.
          const local = engine(storeA, "local", notes, () => now, { identity: MINI });
          expect(await local.handle(add("k4", "from local"))).toEqual({
            ok: true,
            ids: ["local:1"],
          });
          expect(await local.authority()).toEqual(await a.authority());
          expect((await a.handle(add("k5", "after"))).ok).toBe(true);
          const all = await log(a);
          expect(new Set(all.map((c) => c.writer))).toEqual(new Set(["writer"]));
          expect(all.map((c) => c.seq)).toEqual(all.map((_, i) => i + 1));
          expect(await sync(a, b)).toBe(2);
          expect(await b.history()).toEqual(await a.history());
          expect((await b.projections("board")).notes).toEqual(["hello", "from local", "after"]);
        }),
      TIMEOUT,
    );

    it(
      "an event ingested one at a time, as Phase 1 did, rides in the store's next commit, and a replica takes it too",
      () =>
        withPair(backend, async (storeA, storeB) => {
          const a = engine(storeA, "writer", { ...notes, acceptsPeer: () => true }, () => 100, {
            identity: { coordinator: "mini", key: "test-key-mini" },
          });
          const b = await replica(storeB, () => 100);
          await a.handle(add("k1", "local"));
          const [mine] = await a.history();
          const theirs = {
            ...mine,
            node: "peer",
            id: "peer:1",
            hlc: tick("peer", 100),
            actor: { kind: "system", component: "peer" },
            payload: { text: "from a peer", silent: true },
          };
          expect(await a.ingest(theirs, "peer")).toEqual({ ok: true, inserted: true });
          expect(await a.ingest(theirs, "peer")).toEqual({ ok: true, inserted: false });
          // Six minutes ahead: its own code now, with the time it will be acceptable.
          const ahead = { ...theirs, seq: 2, id: "peer:2", hlc: tick("peer", 100 + 360_000) };
          expect(await a.ingest(ahead, "peer")).toEqual({
            ok: false,
            error: "clock-skew",
            retryAt: 100 + 60_000,
          });
          expect(
            (await log(a)).map((c) => [`${c.writer}:${c.seq}`, c.events.map((e) => e.id)]),
          ).toEqual([
            ["writer:1", []],
            ["writer:2", ["writer:1"]],
            ["writer:3", ["peer:1"]],
          ]);
          expect(await sync(a, b)).toBe(3);
          expect(await b.history()).toEqual(await a.history());
          expect((await b.projections("board")).notes).toEqual(["local", "from a peer"]);
        }),
      TIMEOUT,
    );

    it(
      "pages whole commits by count and by bytes, stubs one too large for the page, and says where a cursor it can't serve stands",
      () =>
        withStores(backend, async (open) => {
          const store = await open();
          try {
            const app = coordinator(store, () => 100);
            for (let i = 1; i <= 5; i++) await app.handle(add(`k${i}`, `note ${i}`));
            const all = await log(app);
            const refs = all.map(({ writer, seq, chain }) => ({ writer, seq, chain }));
            const head = refs[5];
            expect(all.length).toBe(6);
            expect(await app.commits(undefined, 2, 1_000_000)).toEqual({
              commits: all.slice(0, 2),
              head,
            });
            // A page stops before the commit that would cross the byte limit.
            const size = ({ chain: _chain, ...body }: LogCommit) =>
              chained(genesis("writer"), body).bytes;
            const fits = size(all[2] as LogCommit) + size(all[3] as LogCommit);
            expect(await app.commits(refs[1], 10, fits)).toEqual({
              commits: all.slice(2, 4),
              head,
            });
            expect(await app.commits(refs[1], 10, fits - 1)).toEqual({ commits: [all[2]], head });
            expect(await app.commits(head, 10, 1_000_000)).toEqual({ commits: [], head });
            expect(await app.commits(refs[2], 0, 1_000_000)).toEqual({ commits: [], head });

            // A commit larger than a page on its own travels as a stub, and is read alone.
            const big = all[3] as LogCommit;
            const stubbed = await app.commits(refs[2], 1, size(big) - 1);
            expect(stubbed).toEqual({
              commits: [{ stub: true, ref: refs[3], sizeBytes: size(big) }],
              head,
            });
            const bytes = await app.commit(refs[3] as (typeof refs)[number]);
            expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual(big);
            expect(bytes?.byteLength).toBeGreaterThan(size(big));

            const chain = `sha256:${"0".repeat(64)}`;
            expect(await app.commit({ writer: "writer", seq: 2, chain })).toBeUndefined();
            expect(await app.commit({ writer: "writer", seq: 99, chain })).toBeUndefined();
            expect(await app.commits({ writer: "nobody", seq: 1, chain }, 10, 1000)).toEqual({
              error: "fork",
            });
            expect(await app.commits({ writer: "writer", seq: 2, chain }, 10, 1000)).toEqual({
              error: "fork",
            });
            expect(await app.commits({ writer: "writer", seq: 7, chain }, 10, 1000)).toEqual({
              error: "ahead",
            });
          } finally {
            await store.close();
          }
        }),
      TIMEOUT,
    );

    it(
      "checks a commit it already holds against the one held: a replay with another body under the original chain is refused",
      () =>
        withPair(backend, async (storeA, storeB) => {
          const a = coordinator(storeA, () => 100);
          const b = await replica(storeB, () => 100);
          await a.handle(add("k1", "hello"));
          await sync(a, b);
          const [start, commit] = await log(a);
          if (!start || !commit) throw new Error("no commits");
          const head = await b.head();
          // The same commits again: held, nothing to do.
          expect(await b.ingestCommit(start, "mini")).toEqual({ ok: true, inserted: false });
          expect(await b.ingestCommit(commit, "mini")).toEqual({ ok: true, inserted: false });
          // The original chain string with another body: an altered event, an altered receipt,
          // a dropped queue change, and a `start` with another baseline.
          const [event] = commit.events;
          const [receipt] = commit.receipts ?? [];
          if (!event || !receipt) throw new Error("the commit has no event or receipt");
          const mismatch = { ok: false, error: "chain-mismatch" };
          for (const forged of [
            { ...commit, events: [{ ...event, payload: { text: "forged" } }] },
            { ...commit, receipts: [{ ...receipt, events: [] }] },
            { ...commit, queue: commit.queue?.slice(1) },
            {
              ...start,
              authority: { ...start.authority, baseline: { events: 9, receipts: 0, rows: 0 } },
            },
          ])
            expect(await b.ingestCommit(forged, "mini")).toEqual(mismatch);
          expect(await b.head()).toEqual(head);
          expect(await b.history()).toEqual(await a.history());
        }),
      TIMEOUT,
    );

    it(
      "gates every lease mutator: an engine refused the store releases no lease and moves no generation, and a team's generation stays 1",
      () =>
        withPair(backend, async (store, single) => {
          {
            const now = 100;
            const a = coordinator(store, () => now);
            await a.handle(add("k0", "started"));
            const granted = await a.leases.claim("board", "w1", 60_000);
            if (!granted.ok) throw new Error("claim failed");
            const refused = { ok: false, error: "not-authority" };
            const others = [
              // The store started elsewhere, the solo entry point on it, and a replica's engine.
              engine(store, "writer", notes, () => now, {
                identity: { coordinator: "laptop", key: "test-key-laptop" },
              }),
              engine(store, "local", notes, () => now),
              engine(store, "copy", notes, () => now, { role: "replica" }),
            ];
            for (const other of others) {
              expect(await other.leases.release(granted.lease)).toEqual(refused);
              expect(await other.leases.promote()).toEqual(refused);
            }
            // The lease is still its holder's, under the generation it was granted in.
            expect((await a.leases.renew(granted.lease, 60_000)).ok).toBe(true);
            // Nothing promotes in team mode, the coordinator included.
            expect(await a.leases.promote()).toEqual({ ok: false, error: "not-solo" });
            expect(await a.authority()).toEqual({
              state: "coordinator",
              authority: authority("writer"),
            });
            expect((await a.leases.renew(granted.lease, 60_000)).ok).toBe(true);
            expect(await a.leases.release(granted.lease)).toEqual({ ok: true });
          }
          {
            const solo = engine(single, "writer", notes, () => 100);
            expect((await solo.handle(add("k0", "solo"))).ok).toBe(true);
            // Once a coordinator identity is bound to it, the store is a team's: an engine
            // that names none no longer writes it.
            const bound = engine(single, "writer", notes, () => 100, { identity: MINI });
            expect((await bound.handle(add("k1", "team"))).ok).toBe(true);
            expect(await solo.handle(add("k2", "solo"))).toEqual({
              ok: false,
              error: "not-authority",
            });
            expect(await solo.leases.promote()).toEqual({ ok: false, error: "not-authority" });
          }
        }),
      TIMEOUT,
    );

    it(
      "a team's coordinator refuses a store solo mode promoted, before it binds or starts it: the store stays solo's, at its own generation",
      () =>
        withPair(backend, async (store, unstarted) => {
          const team = (on: typeof store) =>
            engine(on, "writer", notes, () => 100, { identity: MINI });
          const record = (on: typeof store) =>
            on.transaction(async (tx) => ({
              role: await tx.get("authority", "role"),
              head: await tx.get("commit", "head"),
              generation: await tx.get("clock", "generation"),
            }));
          const refusal = /promoted in solo mode \(its lease generation is 2\).*epoch 1/;
          const denied = { ok: false, error: "not-authority" };

          // Solo mode keeps Phase 1's bump: it fences every lease granted before it.
          const solo = engine(store, "writer", notes, () => 100);
          expect((await solo.handle(add("k0", "solo"))).ok).toBe(true);
          const early = await solo.leases.claim("board", "w1", 60_000);
          if (!early.ok) throw new Error("claim failed");
          expect(await solo.leases.promote()).toEqual({ ok: true, generation: 2 });
          expect(await solo.leases.renew(early.lease, 60_000)).toEqual({
            ok: false,
            error: "stale-fence",
          });
          const fenced = await solo.leases.claim("board", "w1", 60_000);
          if (!fenced.ok) throw new Error("claim failed");
          expect(fenced.lease.generation).toBe(2);

          // The log's `start` says epoch 1, and leases are out under generation 2. A team's
          // coordinator would advertise one and have recorded the other, so it takes neither.
          const before = await record(store);
          const bound = team(store);
          await expect(bound.handle(add("k1", "team"))).rejects.toThrow(refusal);
          await expect(bound.authority()).rejects.toBeInstanceOf(PromotedStore);
          await expect(bound.dispatch(async () => null)).rejects.toBeInstanceOf(PromotedStore);
          await expect(bound.fireTimer()).rejects.toBeInstanceOf(PromotedStore);
          // The lease calls, which answer with values, grant and change nothing either.
          expect(await bound.leases.claim("other", "w2", 60_000)).toEqual(denied);
          expect(await bound.leases.renew(fenced.lease, 60_000)).toEqual(denied);
          expect(await bound.leases.release(fenced.lease)).toEqual(denied);
          expect(await bound.leases.promote()).toEqual(denied);
          expect(await record(store)).toEqual(before);
          expect(JSON.parse(before.role ?? "{}").identity).toBeUndefined();
          // What the store is can still be read.
          expect(await bound.stored()).toEqual({ role: "coordinator", empty: false });

          // Still solo's: one epoch, the generation, in what it says and in its leases.
          expect(await solo.authority()).toEqual({
            state: "coordinator",
            authority: {
              epoch: 2,
              coordinator: "writer",
              writer: "writer",
              key: "",
              how: "initial",
            },
          });
          expect((await solo.leases.renew(fenced.lease, 60_000)).ok).toBe(true);
          expect((await solo.handle(add("k2", "solo again"))).ok).toBe(true);
          expect(
            (await log(solo)).map((c) =>
              c.authority?.kind === "start" ? c.authority.authority.epoch : undefined,
            ),
          ).toEqual([1, undefined, undefined]);

          // A promoted store nothing has started yet is refused the same way: no `start` is
          // written for a team on it.
          const first = engine(unstarted, "writer", notes, () => 100);
          expect((await first.leases.claim("board", "w1", 60_000)).ok).toBe(true);
          expect(await first.leases.promote()).toEqual({ ok: true, generation: 2 });
          await expect(team(unstarted).handle(add("k1", "team"))).rejects.toThrow(refusal);
          expect(await team(unstarted).leases.claim("other", "w2", 60_000)).toEqual(denied);
          expect(await record(unstarted)).toEqual({
            role: undefined,
            head: undefined,
            generation: "2",
          });
          expect((await first.handle(add("k1", "solo"))).ok).toBe(true);
        }),
      TIMEOUT,
    );

    it(
      "a replica's engine binds no coordinator identity, whatever it was configured with: not to a solo store, and not to one solo mode promoted",
      () =>
        withPair(backend, async (store, plain) => {
          const record = (on: typeof store) =>
            on.transaction(async (tx) => ({
              role: await tx.get("authority", "role"),
              head: await tx.get("commit", "head"),
              generation: await tx.get("clock", "generation"),
            }));
          for (const [on, promote] of [
            [store, true],
            [plain, false],
          ] as const) {
            const solo = engine(on, "writer", notes, () => 100);
            expect((await solo.handle(add("k0", "solo"))).ok).toBe(true);
            if (promote) expect(await solo.leases.promote()).toEqual({ ok: true, generation: 2 });
            const before = await record(on);
            expect(before.generation).toBe(promote ? "2" : undefined);

            // A replica's process pointed at the store, with the team's identity in its options.
            const reader = engine(on, "writer", notes, () => 100, {
              role: "replica",
              identity: MINI,
            });
            expect(await reader.head()).toEqual(await solo.head());
            expect(await reader.authority()).toEqual({ state: "replica" });
            expect(await reader.baseline()).toEqual(ZERO);
            expect((await log(reader)).length).toBe(2);
            expect(await reader.receipt("k0")).toMatchObject({ key: "k0" });
            expect(await reader.handle(add("k1", "copy"))).toEqual({
              ok: false,
              error: "not-authority",
            });
            expect(await reader.dispatch(async () => null)).toEqual({
              status: "idle",
              refused: "not-authority",
            });
            expect(await reader.leases.claim("board", "w1", 60_000)).toEqual({
              ok: false,
              error: "not-authority",
            });
            expect(await record(on)).toEqual(before);
            expect(JSON.parse(before.role ?? "{}").identity).toBeUndefined();

            // Still solo's: bound to the identity, it would refuse the engine that wrote it.
            expect((await solo.handle(add("k2", "solo again"))).ok).toBe(true);
            expect(await solo.authority()).toMatchObject({
              state: "coordinator",
              authority: { epoch: promote ? 2 : 1, key: "" },
            });
          }
        }),
      TIMEOUT,
    );

    it(
      "a team's coordinator refuses a store that is bound and stands at generation 2, however it was bound: it advertises no epoch its log didn't start",
      () =>
        withPair(backend, async (started, boundLater) => {
          const team = (on: typeof started) =>
            engine(on, "writer", notes, () => 100, { identity: MINI });
          const record = (on: typeof started) =>
            on.transaction(async (tx) => ({
              role: await tx.get("authority", "role"),
              head: await tx.get("commit", "head"),
              generation: await tx.get("clock", "generation"),
              leases: await tx.entries?.("lease"),
            }));
          const denied = { ok: false, error: "not-authority" };

          // One store a team's coordinator started, one a solo engine started and a team's
          // coordinator was bound to afterwards.
          expect((await team(started).handle(add("k0", "team"))).ok).toBe(true);
          expect(
            (await engine(boundLater, "writer", notes, () => 100).handle(add("k0", "s"))).ok,
          ).toBe(true);
          expect((await team(boundLater).handle(add("k1", "team"))).ok).toBe(true);
          expect(JSON.parse((await record(started)).role ?? "{}").authority.key).toBe(MINI.key);
          expect(JSON.parse((await record(boundLater)).role ?? "{}").identity).toEqual(MINI);

          for (const store of [started, boundLater]) {
            const lease = await team(store).leases.claim("board", "w1", 60_000);
            if (!lease.ok) throw new Error("claim failed");
            expect(await team(store).authority()).toMatchObject({ authority: { epoch: 1 } });
            // No call of this version's leaves a bound store here: `promote` is solo mode's.
            expect(await team(store).leases.promote()).toEqual({ ok: false, error: "not-solo" });
            await store.transaction((tx) => tx.put("clock", "generation", "2"));
            const before = await record(store);

            const again = team(store);
            await expect(again.handle(add("k9", "team"))).rejects.toThrow(
              /bound to a team's coordinator.*lease generation is 2.*epoch 1/,
            );
            await expect(again.authority()).rejects.toBeInstanceOf(PromotedStore);
            await expect(again.head()).rejects.toBeInstanceOf(PromotedStore);
            await expect(again.dispatch(async () => null)).rejects.toBeInstanceOf(PromotedStore);
            await expect(again.fireTimer()).rejects.toBeInstanceOf(PromotedStore);
            expect(await again.leases.claim("other", "w2", 60_000)).toEqual(denied);
            expect(await again.leases.renew(lease.lease, 60_000)).toEqual(denied);
            expect(await again.leases.release(lease.lease)).toEqual(denied);
            expect(await again.leases.promote()).toEqual(denied);
            expect(await again.stored()).toEqual({ role: "coordinator", empty: false });
            expect(await record(store)).toEqual(before);
          }
        }),
      TIMEOUT,
    );

    it(
      "appended resolves when a commit lands after the cursor, and on abort",
      () =>
        withStores(backend, async (open) => {
          const store = await open();
          try {
            const app = coordinator(store, () => 100, { appendPollMs: 20 });
            const settled = (promise: Promise<void>) => {
              let done = false;
              promise.then(() => {
                done = true;
              });
              return async () => {
                await new Promise((resolve) => setTimeout(resolve, 60));
                return done;
              };
            };
            const stop = new AbortController();
            // The log has its `start` from the first time it is asked.
            await app.appended(undefined, stop.signal);
            const first = app.appended(await app.head(), stop.signal);
            const firstDone = settled(first);
            expect(await firstDone()).toBe(false);
            await app.handle(add("k1", "one"));
            await first;
            // Nothing after the head yet; a commit by another engine on the store is seen too.
            const second = app.appended(await app.head(), stop.signal);
            const secondDone = settled(second);
            expect(await secondDone()).toBe(false);
            await engine(store, "local", notes, () => 100, { identity: MINI }).handle(
              add("k2", "two"),
            );
            await second;
            // A cursor this log doesn't hold resolves at once, so the caller asks and learns why.
            await app.appended({ writer: "nobody", seq: 1, chain: "sha256:00" }, stop.signal);
            const third = app.appended(await app.head(), stop.signal);
            const thirdDone = settled(third);
            expect(await thirdDone()).toBe(false);
            stop.abort();
            await third;
          } finally {
            await store.close();
          }
        }),
      TIMEOUT,
    );
  });

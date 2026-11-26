// Replication in Phase 2's single-writer world (ADR-0013, ADR-0018): one coordinator, the only
// writer, and a read-only replica that follows it over a real Unix socket. Chain checks, a
// coordinator restart mid-tail, cursor loss, page and stub limits, skew, authority binding, a
// restored store and `rebuild`.
import { copyFile, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { chained } from "@agentrail/core";
import { describe, expect, it } from "vitest";
import {
  type CommitStub,
  type LogCommit,
  type LogPage,
  type PeerRequest,
  type PeerResponse,
  SYNC_LIMITS,
  SYNC_ROUTES,
  type SyncErrorBody,
  type SyncWelcome,
} from "../src/index.ts";
import {
  AUTHORITY,
  add,
  allCommits,
  body,
  expectEqualLogs,
  inWorld,
  nothing,
  tapped,
  until,
  type World,
  withBody,
} from "./support.ts";

const TIMEOUT = 30_000;
const isLog = (request: PeerRequest) => request.path.startsWith(SYNC_ROUTES.log);
const isHello = (request: PeerRequest) => request.path === SYNC_ROUTES.hello;
const isCommit = (request: PeerRequest) => request.path.startsWith("/sync/v1/commits/");
type Page = { ok: true; value: LogPage };

/** A page with its commits changed, as a tampering path would send it. */
const rewrite =
  (change: (commits: (LogCommit | CommitStub)[], page: LogPage) => Partial<LogPage>) =>
  (request: PeerRequest, response: PeerResponse) => {
    if (!isLog(request) || response.status !== 200) return undefined;
    const page = body<Page>(response);
    if (page.value.commits.length === 0) return undefined;
    return withBody(response, {
      ok: true,
      value: { ...page.value, ...change(page.value.commits, page.value) },
    });
  };

/** Some history on the coordinator: commands, a delivery, a settled row with no event, timers. */
async function someHistory(w: World) {
  const a = w.coordinator;
  await a.handle(add("k1", "hello"));
  await a.handle(nothing("k2"));
  expect((await a.dispatch(async () => ({ posted: true }))).status).toBe("recorded");
  await a.handle(add("k3", "again", "side"));
  expect((await a.dispatch(async () => null)).status).toBe("recorded");
  await a.handle(add("k4", "pending"));
  await a.dispatch(async () => {
    throw new Error("offline");
  }, 10);
  w.time.now = 1000;
  expect(await a.fireTimer()).toBe(true);
  return ["k1", "k2", "k3", "k4"];
}

async function stopped(run: { status(): { state: string } }) {
  await until(() => run.status().state === "stopped", "the replicator to stop");
}

describe("replication over a Unix socket", () => {
  it(
    "two engines: the replica holds the coordinator's history, projections, receipts, attempts and dormant queues, and follows it live",
    () =>
      inWorld(async (w) => {
        const keys = await someHistory(w);
        const run = w.replicate();
        await until(w.caughtUp, "the first copy");
        await until(() => run.status().state === "tailing", "tailing");
        expect(run.status()).toEqual({
          state: "tailing",
          coordinator: "mini",
          syncedAt: 1000,
          lagCommits: 0,
        });
        // Only the socket's owner can connect.
        expect((await stat(w.socketPath)).mode & 0o777).toBe(0o600);
        expect(await w.log.baseline()).toBe(true);
        expect(await w.log.authority()).toEqual({ state: "replica", following: AUTHORITY });

        // A commit made while the replica is long-polling arrives without a new hello.
        const hellos = () => w.served.filter((r) => r.path === SYNC_ROUTES.hello).length;
        const before = hellos();
        await w.coordinator.handle(add("k5", "live"));
        await until(w.caughtUp, "the live commit");
        expect(hellos()).toBe(before);
        await expectEqualLogs(w, expect, [...keys, "k5"]);

        // The replica never writes: commands, timers and dispatch are refused, queues dormant.
        w.time.now += 100_000;
        expect(await w.replica.handle(add("k9", "no"))).toEqual({
          ok: false,
          error: "not-authority",
        });
        expect(await w.replica.fireTimer()).toBe(false);
        expect(await w.replica.dispatch(async () => null)).toEqual({
          status: "idle",
          refused: "not-authority",
        });
        await expectEqualLogs(w, expect, [...keys, "k5"]);

        // The coordinator saw who called: the socket's owner, under the id it declared.
        expect(w.seen[0]).toMatchObject({
          kind: "hello",
          peer: { transport: "unix", node: "laptop", roles: ["replica"] },
          hello: { protocol: 1, roles: ["replica"] },
        });
        await run.stop();
      }),
    TIMEOUT,
  );

  it(
    "a coordinator restart mid-tail: the long-poll fails, the replica keeps what it holds, and resumes from its last commit",
    () =>
      inWorld(async (w) => {
        const requests: string[] = [];
        const run = w.replicate(
          {},
          { transport: tapped(w.transport, { request: (r) => requests.push(r.path) }) },
        );
        await w.coordinator.handle(add("k1", "before"));
        await until(w.caughtUp, "the first copy");
        await until(() => run.status().state === "tailing", "tailing");
        const held = await w.log.last();
        const incarnation = w.coordinator.incarnation;

        await w.stopCoordinator();
        await until(
          () => run.status().state === "connecting" && run.status().error?.code === "unavailable",
          "the replicator to notice",
        );
        // Stale, and it says so; nothing it held is lost.
        expect(run.status().syncedAt).toBe(100);
        expect(await w.log.last()).toEqual(held);
        expect((await w.replica.history()).length).toBe(1);

        requests.length = 0;
        await w.startCoordinator();
        expect(w.coordinator.incarnation).not.toBe(incarnation);
        await w.coordinator.handle(add("k2", "after"));
        await until(w.caughtUp, "the replica to catch up after the restart");
        await until(() => run.status().state === "tailing", "tailing again");
        // It said hello again, then asked after the commit it held: nothing was copied twice.
        const first = requests.filter((path) => path.startsWith(SYNC_ROUTES.log))[0];
        expect(requests).toContain(SYNC_ROUTES.hello);
        expect(first).toContain(`after=${encodeURIComponent(`writer:${held?.seq}`)}`);
        expect(first).toContain(`chain=${encodeURIComponent(held?.chain ?? "")}`);
        expect(run.status().error).toBeUndefined();
        await expectEqualLogs(w, expect, ["k1", "k2"]);
        await run.stop();
      }),
    TIMEOUT,
  );

  it(
    "cursor loss: a restarted replica resumes from its log, a lost cursor re-ingests as no-ops, and a lost disk copies from the start",
    () =>
      inWorld(async (w) => {
        const keys = await someHistory(w);
        await w.sync({ pageCommits: 3 });
        const held = await w.log.last();
        await w.coordinator.handle(add("k5", "more"));

        // A restart: the cursor is whatever the store holds, so the first page asks after it.
        await w.restartReplica();
        expect(await w.log.last()).toEqual(held);
        const paths: string[] = [];
        const tap = tapped(w.transport, { request: (r) => paths.push(r.path) });
        let run = w.replicate({}, { transport: tap });
        await until(w.caughtUp, "the restarted replica");
        await run.stop();
        expect(paths.find((path) => path.startsWith(SYNC_ROUTES.log))).toContain(
          `after=${encodeURIComponent(`writer:${held?.seq}`)}`,
        );

        // The cursor is lost, then stale: pages come again from the start, then from an old
        // commit. Every commit already held is a no-op, and nothing is held twice.
        await w.coordinator.handle(add("k6", "and more"));
        const commits = await allCommits(w.coordinator);
        const old = commits[2];
        if (!old) throw new Error("expected at least three commits");
        const answers = [
          undefined,
          undefined,
          { writer: old.writer, seq: old.seq, chain: old.chain },
        ];
        let asked = 0;
        const forgetful = {
          ...w.log,
          last: async () => (asked < 3 ? answers[asked++] : w.log.last()),
        };
        paths.length = 0;
        run = w.replicate({ pageCommits: 4 }, { transport: tap, log: forgetful });
        await until(w.caughtUp, "the forgetful replica");
        await run.stop();
        const logs = paths.filter((path) => path.startsWith(SYNC_ROUTES.log));
        expect(logs[0]).not.toContain("after=");
        expect(logs[1]).toContain(`after=${encodeURIComponent("writer:3")}`);
        await expectEqualLogs(w, expect, [...keys, "k5", "k6"]);

        // The disk is lost: an empty store, copying until it holds `start` again.
        await w.loseReplicaDisk();
        expect(await w.log.last()).toBeUndefined();
        expect(await w.log.baseline()).toBe(false);
        run = w.replicate();
        await until(w.caughtUp, "the new disk");
        await run.stop();
        expect(run.statuses.some((s) => s.state === "copying")).toBe(true);
        await expectEqualLogs(w, expect, [...keys, "k5", "k6"]);
      }),
    TIMEOUT,
  );

  it(
    "page and stub limits: pages stay within pageBytes and pageCommits, and a commit too large for a page moves as a stub",
    () =>
      inWorld(async (w) => {
        const keys = await someHistory(w);
        // Larger than a whole page: it can only move as a stub.
        await w.coordinator.handle(add("big", "x".repeat(3000)));
        await w.coordinator.handle(add("k6", "after the big one"));
        w.paging({ pageBytes: 1500, pageCommits: 3 });

        const pages: { bytes: number; entries: number; stubs: number; more: boolean }[] = [];
        const fetched: string[] = [];
        const run = w.replicate(
          { pageCommits: 500 },
          {
            transport: tapped(w.transport, {
              request: (r) => {
                if (isCommit(r)) fetched.push(r.path);
              },
              answer: (request, response) => {
                if (isLog(request) && response.status === 200) {
                  const page = body<Page>(response).value;
                  pages.push({
                    bytes: response.body.byteLength,
                    entries: page.commits.length,
                    stubs: page.commits.filter((c) => "stub" in c).length,
                    more: page.more,
                  });
                }
                return undefined;
              },
            }),
          },
        );
        await until(w.caughtUp, "the replica to catch up");
        await run.stop();

        const total = (await allCommits(w.coordinator)).length;
        const full = pages.filter((p) => p.entries > 0);
        expect(full.reduce((sum, p) => sum + p.entries, 0)).toBe(total);
        expect(full.length).toBeGreaterThan(total / 3 - 1);
        for (const page of pages) {
          expect(page.bytes).toBeLessThanOrEqual(1500);
          expect(page.entries).toBeLessThanOrEqual(3);
        }
        // `more` is false exactly on the page that ends at the head.
        expect(full.map((p) => p.more)).toEqual([...full.slice(1).map(() => true), false]);
        const stubs = full.reduce((sum, p) => sum + p.stubs, 0);
        expect(stubs).toBeGreaterThanOrEqual(1);
        expect(fetched.length).toBe(stubs);
        expect(fetched[0]).toMatch(
          /^\/sync\/v1\/commits\/writer\/\d+\?chain=sha256%3A[0-9a-f]{64}$/,
        );
        await expectEqualLogs(w, expect, [...keys, "big", "k6"]);
      }),
    TIMEOUT,
  );

  it(
    "limits hold on both ends: an oversized request is refused, and so is a page over pageCommits or pageBytes",
    () =>
      inWorld(async (w) => {
        await w.coordinator.handle(add("k1", "hello"));
        const large = await w.transport.request(w.address, {
          method: "POST",
          path: SYNC_ROUTES.hello,
          body: new Uint8Array(SYNC_LIMITS.requestBytes + 1),
        });
        expect(large.ok && large.value.status).toBe(413);
        expect(large.ok && body<SyncErrorBody>(large.value).error.code).toBe("too_large");

        // A coordinator that sends more than a page may hold is not believed.
        for (const inflate of ["commits", "bytes"] as const) {
          const run = w.replicate(
            {},
            {
              transport: tapped(w.transport, {
                answer: rewrite((commits, page) =>
                  inflate === "commits"
                    ? { commits: Array(SYNC_LIMITS.pageCommits + 1).fill(commits[0]) }
                    : ({
                        ...page,
                        padding: "x".repeat(SYNC_LIMITS.pageBytes),
                      } as Partial<LogPage>),
                ),
              }),
            },
          );
          await until(() => run.status().error !== undefined, `the ${inflate} refusal`);
          expect(run.status().error?.message).toContain(
            inflate === "commits" ? "pageCommits" : "pageBytes",
          );
          await run.stop();
          expect(await w.log.last()).toBeUndefined();
        }
      }),
    TIMEOUT,
  );

  it(
    "a coordinator that keeps answering with commits already held, saying more is ready, is backed off from, not spun on",
    () =>
      inWorld(async (w) => {
        await w.coordinator.handle(add("k1", "hello"));
        await w.coordinator.handle(add("k2", "world"));
        const first = await w.transport.request(w.address, {
          method: "GET",
          path: `${SYNC_ROUTES.log}?limit=2`,
        });
        if (!first.ok) throw new Error(first.error.message);
        const stuck = body<Page>(first.value);
        let pages = 0;
        const slept: number[] = [];
        const run = w.replicate(
          {
            sleep: async (ms) => {
              slept.push(ms);
              await new Promise((resolve) => setTimeout(resolve, 5));
            },
          },
          {
            transport: tapped(w.transport, {
              // Whatever is asked, the same first two commits come back, with more to come.
              answer: (request, response) => {
                if (!isLog(request)) return undefined;
                pages++;
                return withBody(response, { ok: true, value: { ...stuck.value, more: true } });
              },
            }),
          },
        );
        await until(() => slept.length >= 2, "the replicator to back off");
        await run.stop();
        expect(run.statuses.some((s) => s.error?.message.includes("nothing new"))).toBe(true);
        // A handful of pages per attempt, then a pause: never a hot loop.
        expect(pages).toBeLessThanOrEqual(6 * (slept.length + 1));
        // What it was sent was real, and is held; nothing else is.
        expect((await w.log.last())?.seq).toBe(2);
      }),
    TIMEOUT,
  );

  it(
    "skew of six minutes: hello answers clock_skew and nothing is ingested, whichever side checks",
    async () => {
      const skewed = (w: World) => () => w.clock() + 6 * 60_000;
      await inWorld(async (w) => {
        await w.coordinator.handle(add("k1", "hello"));
        const run = w.replicate({ clock: skewed(w) });
        await until(() => run.status().state === "failed", "the refusal");
        expect(run.status().error?.code).toBe("clock_skew");
        await run.stop();
        // The coordinator refused at hello: no page was asked for.
        expect(w.served.every((r) => r.path === SYNC_ROUTES.hello)).toBe(true);
        expect(await w.log.last()).toBeUndefined();
        expect((await w.replica.history()).length).toBe(0);
      });
      // A coordinator that would let the skew pass: the replica checks its answer too.
      await inWorld(
        async (w) => {
          await w.coordinator.handle(add("k1", "hello"));
          const run = w.replicate({ clock: skewed(w) });
          await until(() => run.status().state === "failed", "the replica's own refusal");
          expect(run.status().error?.code).toBe("clock_skew");
          await run.stop();
          expect(w.served.every((r) => r.path === SYNC_ROUTES.hello)).toBe(true);
          expect(await w.log.last()).toBeUndefined();
        },
        { routes: { maxSkewMs: 3_600_000 } },
      );
    },
    TIMEOUT,
  );

  it(
    "chain: a tampered commit, a gap and a commit by another writer are refused, the replica stops (fork) and keeps none of it",
    async () => {
      const cases: Record<string, (commits: LogCommit[]) => LogCommit[]> = {
        // One changed byte in the third commit's event.
        tampered: (commits) => {
          const changed = structuredClone(commits);
          const event = changed[2]?.events[0] as { payload: { text: string } };
          event.payload.text = "hellp";
          return changed;
        },
        // The third commit is missing.
        gap: (commits) => commits.filter((_, i) => i !== 2),
        // The third commit claims another writer.
        "another writer": (commits) =>
          commits.map((commit, i) => (i === 2 ? { ...commit, writer: "other" } : commit)),
      };
      for (const [name, change] of Object.entries(cases))
        await inWorld(async (w) => {
          await w.coordinator.handle(add("k0", "first"));
          await w.coordinator.handle(add("k1", "hello"));
          await w.coordinator.handle(add("k2", "world"));
          const run = w.replicate(
            {},
            {
              transport: tapped(w.transport, {
                answer: rewrite((commits) => ({ commits: change(commits as LogCommit[]) })),
              }),
            },
          );
          await stopped(run);
          expect(run.status().error?.code, name).toBe("fork");
          // Whole commits only: the two before the bad one, and nothing of it or after it.
          expect((await w.log.last())?.seq, name).toBe(2);
          expect(
            (await w.replica.history()).map((e) => e.id),
            name,
          ).toEqual(["writer:1"]);
          expect(await w.replica.receipt("k1"), name).toBeUndefined();
          expect((await w.replica.projections("board")).notes, name).toEqual(["first"]);
          // It stays stopped: no more requests until a person acts.
          const served = w.served.length;
          await new Promise((resolve) => setTimeout(resolve, 60));
          expect(w.served.length, name).toBe(served);
          expect(run.status().state, name).toBe("stopped");
          await run.stop();
        });
    },
    TIMEOUT,
  );

  it(
    "authority: a page or a welcome whose authority has another writer or key stops the replica (fork)",
    () =>
      inWorld(async (w) => {
        await w.coordinator.handle(add("k1", "hello"));
        await w.sync();
        const held = await w.log.last();
        await w.coordinator.handle(add("k2", "more"));

        for (const other of [
          { writer: "other" },
          { key: "test-key-other" },
          { coordinator: "mini2" },
        ]) {
          // On a page.
          let run = w.replicate(
            {},
            {
              transport: tapped(w.transport, {
                answer: rewrite((_commits, page) => ({
                  authority: { ...page.authority, ...other },
                })),
              }),
            },
          );
          await stopped(run);
          expect(run.status().error?.code).toBe("fork");
          await run.stop();
          // At hello.
          run = w.replicate(
            {},
            {
              transport: tapped(w.transport, {
                answer: (request, response) => {
                  if (!isHello(request)) return undefined;
                  const welcome = body<{ ok: true; value: SyncWelcome }>(response).value;
                  return withBody(response, {
                    ok: true,
                    value: { ...welcome, authority: { ...welcome.authority, ...other } },
                  });
                },
              }),
            },
          );
          await stopped(run);
          expect(run.status().error?.code).toBe("fork");
          await run.stop();
          expect(await w.log.last()).toEqual(held);
        }
        // The true coordinator is still followed.
        await w.sync();
        await expectEqualLogs(w, expect, ["k1", "k2"]);
      }),
    TIMEOUT,
  );

  it(
    "a node that isn't the coordinator: a replica's listener answers hello, and not_coordinator for the log",
    () =>
      inWorld(
        async (w) => {
          const run = w.replicate();
          await until(() => run.status().state === "failed", "the refusal");
          expect(run.status().error).toMatchObject({ code: "not_coordinator" });
          await run.stop();
          const page = await w.transport.request(w.address, {
            method: "GET",
            path: SYNC_ROUTES.log,
          });
          expect(page.ok && page.value.status).toBe(409);
          expect(page.ok && body<SyncErrorBody>(page.value).error.code).toBe("not_coordinator");
        },
        // The node at the address was started as a replica.
        { engineOptions: { role: "replica" } },
      ),
    TIMEOUT,
  );

  it(
    "a store restored from a copy: the replica stops with ahead, then fork, and rebuild exports the old log and copies the new one",
    () =>
      inWorld(async (w) => {
        const database = join(w.dir, "coordinator.db");
        const backup = join(w.dir, "backup.db");
        await w.coordinator.handle(add("k1", "kept"));
        await w.coordinator.handle(add("k2", "kept too"));
        await w.stopCoordinator();
        await copyFile(database, backup);
        await w.startCoordinator();
        await w.coordinator.handle(add("k3", "lost in the restore"));
        await w.coordinator.handle(add("k4", "lost too"));
        await w.sync();
        const held = await w.log.last();
        const before = await allCommits(w.replica);

        // The operator restores the backup: the coordinator is behind its replica.
        await w.stopCoordinator();
        await copyFile(backup, database);
        await w.startCoordinator();
        let run = w.replicate();
        await stopped(run);
        expect(run.status().error?.code).toBe("ahead");
        expect(w.seen.at(-1)).toMatchObject({ kind: "refused", code: "ahead", after: held });
        // Refused and logged: it never stops the coordinator.
        expect((await w.coordinator.handle(add("n1", "new history"))).ok).toBe(true);
        await run.stop();

        // The coordinator writes past the replica's head, with other chains: now it is a fork.
        for (const key of ["n2", "n3", "n4"]) await w.coordinator.handle(add(key, "new history"));
        expect((await w.coordinator.head())?.seq).toBeGreaterThan(held?.seq ?? 0);
        run = w.replicate();
        await stopped(run);
        expect(run.status().error?.code).toBe("fork");
        // Either way it never ingests the divergent history.
        expect(await w.log.last()).toEqual(held);
        expect((await w.replica.projections("board")).notes).toEqual([
          "kept",
          "kept too",
          "lost in the restore",
          "lost too",
        ]);

        // `factory replica --rebuild`: the old log is exported, then the new one copied.
        const rebuilt = await run.rebuild();
        if (!rebuilt.ok) throw new Error(rebuilt.error.message);
        expect(rebuilt.value.exported).toBe(before.length);
        const exported = (await readFile(rebuilt.value.path, "utf8"))
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(exported).toEqual(before);
        expect((await stat(rebuilt.value.path)).mode & 0o777).toBe(0o600);
        await until(w.caughtUp, "the rebuilt replica");
        await until(() => run.status().state === "tailing", "tailing");
        expect(run.statuses.map((s) => s.state)).toContain("rebuilding");
        expect(run.status().error).toBeUndefined();
        await run.stop();
        await expectEqualLogs(w, expect, ["k1", "k2", "n1", "n2", "n3", "n4"]);
        expect(await w.replica.receipt("k3")).toBeUndefined();
      }),
    TIMEOUT,
  );

  it(
    "a commit ahead of the replica's clock waits for it, with the cursor kept",
    () =>
      inWorld(async (w) => {
        await w.coordinator.handle(add("k1", "now"));
        await w.sync();
        const held = await w.log.last();
        // The coordinator's clock is six minutes ahead of the replica's when it writes.
        const replicaClock = { now: w.time.now };
        w.time.now += 6 * 60_000;
        await w.coordinator.handle(add("k2", "from the future"));
        const slept: number[] = [];
        // The replica's engine and replicator share `w.clock`, so hold it back for both.
        const future = w.time.now;
        w.time.now = replicaClock.now;
        const run = w.replicate({
          sleep: async (ms, signal) => {
            slept.push(ms);
            await new Promise((resolve) => setTimeout(resolve, 5));
            if (!signal.aborted && slept.length === 3) w.time.now = future;
          },
        });
        await until(() => run.status().error?.code === "clock_skew", "the skew to show");
        expect(await w.log.last()).toEqual(held);
        // It waits for its own clock, never past the longest backoff at a time.
        expect(run.status().error?.retryAfterMs).toBe(60_000);
        await until(w.caughtUp, "the commit to be accepted once the clock is right");
        expect(slept.slice(0, 3)).toEqual([20, 20, 20]);
        await run.stop();
        await expectEqualLogs(w, expect, ["k1", "k2"]);
      }),
    TIMEOUT,
  );

  it(
    "the chain is the contract's: a replica can re-derive every chain it holds",
    () =>
      inWorld(async (w) => {
        await someHistory(w);
        await w.sync();
        let previous: string | undefined;
        for (const commit of await allCommits(w.replica)) {
          const { chain, ...rest } = commit;
          if (previous !== undefined)
            expect(chained(previous as LogCommit["chain"], rest).commit.chain).toBe(chain);
          previous = chain;
        }
      }),
    TIMEOUT,
  );
});

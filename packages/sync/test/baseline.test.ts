// A replica of a migrated Phase 1 store (ADR-0018, "Upgrading a Phase 1 store"; ADR-0013, "A
// replica's baseline" and "Commits"): it is `copying` until it holds `start`, a `start` whose
// baseline doesn't match is refused, and a legacy commit too large for a page moves as a stub.
// The coordinator's store is a real Phase 1 store's rows (packages/store/test/fixtures).
import { chained, type Domain } from "@agentrail/core";
import { describe, expect, it } from "vitest";
import { toy } from "../../core/test/toy.ts";
import { phase1 } from "../../store/test/phase1.ts";
import {
  type CommitStub,
  type LogCommit,
  type LogPage,
  type PeerRequest,
  type PeerResponse,
  SYNC_ROUTES,
} from "../src/index.ts";
import {
  allCommits,
  body,
  expectEqualLogs,
  inWorld,
  pendingRows,
  tapped,
  until,
  type World,
  withBody,
} from "./support.ts";

const TIMEOUT = 30_000;
const BASELINE = { events: 6, receipts: 4, rows: 4 };
/** The fixture's store was started solo, as `test`: its `start` names no transport key. */
const FOLLOWED = { epoch: 1, coordinator: "test", writer: "test", key: "", how: "initial" };
const RECEIPTS = ["one", "two", "three", "zero"];
/** A page size that leaves 400 bytes for commits. */
const PAGE = 1424;
type Page = { ok: true; value: LogPage };

/** A world whose coordinator is the migrated Phase 1 store. */
const migrated = (work: (w: World) => Promise<void>) =>
  phase1("sqlite", (open) =>
    inWorld(work, {
      openCoordinator: open,
      coordinatorNode: "test",
      domain: toy as unknown as Domain<never, never>,
      engineOptions: {},
    }),
  );

describe("a replica's baseline", () => {
  it(
    "is copying, with no baseline, until it has ingested start; then it holds the whole migrated store",
    () =>
      migrated(async (w) => {
        expect(await w.coordinator.baseline()).toEqual(BASELINE);
        const commits = await allCommits(w.coordinator);
        expect(commits.map((c) => [c.seq, c.legacy ?? false, c.authority?.kind])).toEqual([
          ...Array.from({ length: 8 }, (_, i) => [i + 1, true, undefined]),
          [9, false, "start"],
        ]);

        // One commit per page, and the replica's own view after each page.
        const held: { seq: number; baseline: boolean }[] = [];
        const run = w.replicate(
          { pageCommits: 1 },
          {
            log: {
              ...w.log,
              async ingest(commit, sender) {
                const result = await w.log.ingest(commit, sender);
                held.push({
                  seq: (commit as LogCommit).seq,
                  baseline: await w.log.baseline(),
                });
                return result;
              },
            },
          },
        );
        await until(w.caughtUp, "the copy");
        await until(() => run.status().state === "tailing", "tailing");
        await run.stop();

        // False through all eight legacy commits; true once `start` is in.
        expect(held).toEqual([
          ...Array.from({ length: 8 }, (_, i) => ({ seq: i + 1, baseline: false })),
          { seq: 9, baseline: true },
        ]);
        const pages = run.statuses.filter((s) => s.syncedAt !== undefined);
        expect(pages.slice(0, 9).map((s) => [s.state, s.lagCommits])).toEqual([
          ...Array.from({ length: 8 }, (_, i) => ["copying", 8 - i]),
          ["tailing", 0],
        ]);
        // Before the first page, too: connected, and still copying.
        expect(run.statuses.find((s) => s.coordinator === "test")?.state).not.toBe("tailing");
        expect(run.statuses.some((s) => s.state === "copying" && s.syncedAt === undefined)).toBe(
          true,
        );

        expect(await w.log.authority()).toEqual({ state: "replica", following: FOLLOWED });
        expect(await w.replica.baseline()).toEqual(BASELINE);
        await expectEqualLogs(w, expect, RECEIPTS, ["counter"]);
        // Phase 1's pending rows are the replica's dormant queue.
        expect((await pendingRows(w.replicaStore)).length).toBe(BASELINE.rows);
      }),
    TIMEOUT,
  );

  it(
    "refuses a start whose baseline doesn't match the legacy commits before it, and stays without one",
    () =>
      migrated(async (w) => {
        /** `start` claiming one more legacy event than was sent, chained correctly. */
        const inflate = (request: PeerRequest, response: PeerResponse) => {
          if (!request.path.startsWith(SYNC_ROUTES.log) || response.status !== 200)
            return undefined;
          const page = body<Page>(response).value;
          const start = page.commits[0] as LogCommit | undefined;
          if (start?.authority?.kind !== "start") return undefined;
          const previous = new URLSearchParams(request.path.split("?")[1]).get("chain");
          const { chain: _chain, ...rest } = start;
          const forged = chained(previous as LogCommit["chain"], {
            ...rest,
            authority: {
              ...start.authority,
              baseline: { ...start.authority.baseline, events: BASELINE.events + 1 },
            },
          }).commit;
          return withBody(response, { ok: true, value: { ...page, commits: [forged] } });
        };
        const run = w.replicate(
          { pageCommits: 1 },
          { transport: tapped(w.transport, { answer: inflate }) },
        );
        await until(() => run.status().state === "stopped", "the refusal");
        expect(run.status().error?.code).toBe("invalid");
        expect(run.status().error?.message).toContain("baseline-mismatch");
        await run.stop();
        // Every legacy commit is held, `start` isn't, and so there is no baseline to serve from.
        expect((await w.log.last())?.seq).toBe(8);
        expect(await w.log.baseline()).toBe(false);
        expect(await w.replica.baseline()).toBeUndefined();

        // The true `start` still completes it.
        await w.sync();
        expect(await w.log.baseline()).toBe(true);
        await expectEqualLogs(w, expect, RECEIPTS, ["counter"]);
      }),
    TIMEOUT,
  );
});

describe("stubs", () => {
  it(
    "a legacy commit larger than a page arrives as a stub, is fetched alone, re-chains to the stub's reference and is ingested",
    () =>
      migrated(async (w) => {
        // A page with room for 400 bytes of commits: every legacy commit of the fixture is
        // larger, and `start` (about 320 bytes) is not.
        w.paging({ pageBytes: PAGE });
        const stubs: CommitStub[] = [];
        const fetched: { path: string; bytes: number }[] = [];
        const run = w.replicate(
          {},
          {
            transport: tapped(w.transport, {
              answer: (request, response) => {
                if (request.path.startsWith(SYNC_ROUTES.log) && response.status === 200) {
                  expect(response.body.byteLength).toBeLessThanOrEqual(PAGE);
                  for (const entry of body<Page>(response).value.commits)
                    if ("stub" in entry) stubs.push(entry);
                }
                if (request.path.startsWith("/sync/v1/commits/"))
                  fetched.push({ path: request.path, bytes: response.body.byteLength });
                return undefined;
              },
            }),
          },
        );
        await until(w.caughtUp, "the copy");
        await run.stop();

        const commits = await allCommits(w.coordinator);
        const legacy = commits.filter((c) => c.legacy);
        expect(legacy.length).toBe(8);
        expect(stubs.map((s) => s.ref.seq)).toEqual(legacy.map((c) => c.seq));
        for (const stub of stubs) {
          const commit = commits[stub.ref.seq - 1] as LogCommit;
          expect(stub.ref).toEqual({ writer: "test", seq: commit.seq, chain: commit.chain });
          // The size the limits measure: the commit's canonical JSON without its chain.
          const { chain: _chain, ...rest } = commit;
          expect(stub.sizeBytes).toBe(Buffer.byteLength(JSON.stringify(rest)));
          expect(Buffer.byteLength(JSON.stringify(commit))).toBeGreaterThanOrEqual(PAGE - 1024);
        }
        // Each was fetched from the commit route, by its reference, once.
        expect(fetched.map((f) => f.path)).toEqual(
          stubs.map(
            (s) => `/sync/v1/commits/test/${s.ref.seq}?chain=${encodeURIComponent(s.ref.chain)}`,
          ),
        );
        for (const [i, f] of fetched.entries())
          expect(f.bytes).toBeGreaterThanOrEqual(stubs[i]?.sizeBytes ?? 0);
        expect(await w.log.baseline()).toBe(true);
        await expectEqualLogs(w, expect, RECEIPTS, ["counter"]);
      }),
    TIMEOUT,
  );

  it(
    "a fetched commit that isn't the one the stub names, or doesn't re-chain to it, is refused",
    async () => {
      const cases: Record<string, (commit: LogCommit, others: LogCommit[]) => unknown> = {
        // Another commit of the same log.
        "another commit": (_commit, others) => others[0],
        // The right reference, with one changed byte in its event.
        "changed content": (commit) => {
          const changed = structuredClone(commit);
          (changed.events[0] as { payload: unknown }).payload = 41;
          return changed;
        },
        "not a commit": () => "nothing",
      };
      for (const [name, forge] of Object.entries(cases))
        await migrated(async (w) => {
          w.paging({ pageBytes: PAGE });
          const commits = await allCommits(w.coordinator);
          const run = w.replicate(
            {},
            {
              transport: tapped(w.transport, {
                answer: (request, response) => {
                  // The third commit's fetch is answered with something else.
                  if (!request.path.startsWith("/sync/v1/commits/test/3?")) return undefined;
                  return withBody(response, forge(body<LogCommit>(response), commits));
                },
              }),
            },
          );
          await until(() => run.status().state === "stopped", `the refusal of ${name}`);
          expect(run.status().error?.code, name).toBe("fork");
          await run.stop();
          // The two commits before it are held whole; nothing of the third is.
          expect((await w.log.last())?.seq, name).toBe(2);
          expect(
            (await w.replica.history()).map((e) => e.id),
            name,
          ).toEqual(["test:1", "test:2"]);
          expect(await w.log.baseline(), name).toBe(false);
        });
    },
    TIMEOUT,
  );

  it(
    "the commit route: a replica reads a commit by its reference; a wrong chain, an unknown commit and a missing chain are refused",
    () =>
      migrated(async (w) => {
        const [first] = await allCommits(w.coordinator);
        if (!first) throw new Error("expected a commit");
        const get = async (path: string) => {
          const answer = await w.transport.request(w.address, { method: "GET", path });
          if (!answer.ok) throw new Error(answer.error.message);
          return answer.value;
        };
        const chain = encodeURIComponent(first.chain);
        const good = await get(`/sync/v1/commits/test/1?chain=${chain}`);
        expect(good.status).toBe(200);
        expect(body<LogCommit>(good)).toEqual(first);
        // Canonical JSON: sorted keys, no whitespace, exactly the bytes the chain covers.
        const text = new TextDecoder().decode(good.body);
        expect(text.startsWith('{"chain":"sha256:')).toBe(true);
        const other = encodeURIComponent(`sha256:${"0".repeat(64)}`);
        expect((await get(`/sync/v1/commits/test/1?chain=${other}`)).status).toBe(404);
        expect((await get(`/sync/v1/commits/test/99?chain=${chain}`)).status).toBe(404);
        expect((await get(`/sync/v1/commits/other/1?chain=${chain}`)).status).toBe(404);
        expect((await get("/sync/v1/commits/test/1")).status).toBe(400);
        expect((await get(`/sync/v1/commits/test/0?chain=${chain}`)).status).toBe(400);
      }),
    TIMEOUT,
  );
});

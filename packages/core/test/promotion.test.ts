import { expect, it } from "vitest";
import {
  beginHandoff,
  cancelHandoff,
  chained,
  engine,
  genesis,
  isReservedWriterId,
  mintWriterId,
  orderedCommits,
  promoteIn,
  replayPrefix,
  sameTip,
  sealHandoff,
  verifyJournal,
} from "../src/index.ts";
import { add, coordinator, MINI, notes } from "./notes.ts";
import { backends, withStores } from "./stores.ts";

for (const backend of backends)
  it(
    "verifies retirement and global adoption across three writers on " + backend,
    () =>
      withStores(backend, (openA) =>
        withStores(backend, (openB) =>
          withStores(backend, async (openC) => {
            const stores = [await openA(), await openB(), await openC()];
            try {
              let s = stores[0]!;
              let app = coordinator(s, () => 100);
              let local = { node: MINI.coordinator, key: MINI.key };
              for (const [n, targetStore] of stores.slice(1).entries()) {
                const target = { node: "candidate" + n, key: "test-successor-" + n };
                await app.handle(add("key" + n, "hello"));
                const epoch = n + 1;
                const checkpoint = (await app.head())!;
                const r = { epoch, checkpoint, successor: target, operation: "test-operation" };
                await s.transaction((tx) => beginHandoff(tx, r, local));
                expect(await app.leases.claim("board", "test-worker", 100)).toMatchObject({
                  ok: false,
                });
                if (!n) {
                  await s.transaction((tx) => cancelHandoff(tx, r.operation));
                  await expect(s.transaction((tx) => beginHandoff(tx, r, local))).rejects.toThrow(
                    "handoff_canceled",
                  );
                  r.operation = "test-second-operation";
                }
                const sealed = await s.transaction((tx) => sealHandoff(tx, r, local, [], 100));
                expect(await s.transaction((tx) => beginHandoff(tx, r, local))).toEqual(sealed);
                expect((await app.authority()).state).toBe("retired");
                expect((await app.handle(add("never", "no"))).ok).toBe(false);
                const reopened = engine(s, "workflow", notes, () => 100, {
                  identity: { coordinator: local.node, key: local.key },
                });
                expect((await reopened.authority()).state).toBe("retired");
                const copy = await s.transaction(async (tx) => {
                  const p = await verifyJournal(tx);
                  const commits = [];
                  for await (const c of orderedCommits(tx)) commits.push(c);
                  return { p, commits };
                });
                await targetStore.transaction((t) =>
                  replayPrefix(t, notes, copy.p.authority, copy.commits, 100),
                );
                const a = await targetStore.transaction((tx) =>
                  promoteIn(tx, {
                    target,
                    epoch: epoch + 1,
                    adopted: sealed.final,
                    now: 100,
                    missing: [],
                  }),
                );
                expect(a.writer).toBe(mintWriterId(epoch + 1, target.key));
                app = engine(targetStore, "workflow", notes, () => 100, {
                  identity: { coordinator: target.node, key: target.key },
                });
                const opening = (await app.head())!;
                expect(opening.seq).toBe(1);
                const page = await app.commits(sealed.final, 5, Infinity);
                if ("error" in page || !page.commits[0] || "stub" in page.commits[0])
                  throw new Error("opening missing");
                const { chain, ...body } = page.commits[0];
                expect(chained(sealed.final.chain, body).commit.chain).toBe(chain);
                expect(chained(genesis(opening.writer), body).commit.chain).not.toBe(chain);
                expect(sameTip((await targetStore.transaction(verifyJournal)).tip, opening)).toBe(
                  true,
                );
                local = target;
                s = targetStore;
              }
            } finally {
              for (const s of stores) await s.close();
            }
          }),
        ),
      ),
    30000,
  );
it("reserves only minted writer shapes", () => {
  expect(isReservedWriterId("e2-standard-4")).toBe(false);
  expect(isReservedWriterId(mintWriterId(999999, "test-key"))).toBe(true);
  expect(() => mintWriterId(1000000, "test-key")).toThrow();
});

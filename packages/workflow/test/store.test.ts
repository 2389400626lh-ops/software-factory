import { engine } from "@agentrail/core";
import { describe, expect, it } from "vitest";
import { backends, withStores } from "../../core/test/stores.ts";
import { command, toy } from "../../core/test/toy.ts";
import { memoryStore } from "../src/index.ts";
import { setup } from "./fixture.ts";

describe("memoryStore", () => {
  it("behaves like the SQL stores for the core engine: receipts, effects, timers, replay", async () => {
    let now = 100;
    const app = engine(memoryStore(), "local", toy, () => now);
    const first = await app.handle(command("one", 3));
    expect(await app.handle(command("one", 3))).toEqual(first);
    expect(await app.handle(command("one", 4))).toEqual({ ok: false, error: "key-conflict" });
    await app.handle(command("two", -1));
    expect((await app.dispatch(async () => 1)).status).toBe("recorded");
    expect(
      (
        await app.dispatch(async () => {
          throw new Error("lost");
        }, 10)
      ).status,
    ).toBe("retry");
    expect((await app.dispatch(async () => 1)).status).toBe("idle");
    now = 200;
    expect((await app.dispatch(async () => 2)).status).toBe("recorded");
    expect(await app.fireTimer()).toBe(true);
    expect(await app.fireTimer()).toBe(true);
    expect(await app.fireTimer()).toBe(false);
    expect((await app.projections("counter")).total).toBe(2);
    expect(await app.replay()).toEqual({
      matches: true,
      rebuilt: await app.projections("counter"),
    });
  });

  it("rolls a failed transaction back whole", async () => {
    const store = memoryStore();
    await store.transaction(async (tx) => tx.put("clock", "a", "1"));
    await expect(
      store.transaction(async (tx) => {
        await tx.put("clock", "a", "2");
        await tx.enqueue({ kind: "timer", key: "t", due: 1, body: "{}" });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await store.transaction((tx) => tx.get("clock", "a"))).toBe("1");
    expect(await store.transaction((tx) => tx.next("timer", 10))).toBeUndefined();
  });
});

for (const backend of backends)
  it(`runs the low-risk path on ${backend}`, () =>
    withStores(backend, async (open) => {
      const store = await open();
      try {
        const t = await setup({ store });
        const runId = await t.submit();
        await t.drain();
        await t.decide(runId, "approve");
        await t.drain();
        expect((await t.view(runId)).status).toBe("succeeded");
        expect((await t.checkLog()).matches).toBe(true);
      } finally {
        await store.close();
      }
    }));

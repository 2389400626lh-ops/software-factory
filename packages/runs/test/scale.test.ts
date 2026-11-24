import type { EventStore } from "@agentrail/store";
import { expect, it } from "vitest";
import { engine } from "../../core/src/index.ts";
import { backends, withStores } from "../../core/test/stores.ts";
import { runDomain } from "../src/index.ts";
import { config, sys } from "./fixture.ts";

for (const backend of backends)
  it(
    `reads and writes the same projection bytes after adding 256 runs on ${backend}`,
    async () =>
      withStores(backend, async (open) => {
        const db = await open();
        try {
          let bytes = 0;
          const counting: EventStore = {
            close: () => db.close(),
            transaction: (work) =>
              db.transaction((tx) =>
                work({
                  ...tx,
                  async get(bucket, key) {
                    const value = await tx.get(bucket, key);
                    if (bucket === "projection") bytes += value?.length ?? 0;
                    return value;
                  },
                  put(bucket, key, value) {
                    if (bucket === "projection") bytes += value.length;
                    return tx.put(bucket, key, value);
                  },
                }),
              ),
          };
          const app = engine(counting, "local", runDomain, () => 100);
          async function start(runId: string) {
            const stream = `run:${runId}`;
            await app.handle({
              stream,
              key: stream,
              actor: sys,
              body: { revision: 0, command: { type: "create", config: { ...config, runId } } },
            });
            bytes = 0;
            const result = await app.handle({
              stream,
              key: `start/${stream}`,
              actor: sys,
              body: { revision: 1, command: { type: "start" } },
            });
            expect(result.ok && result.ids.length).toBe(1);
            return bytes;
          }
          const small = await start("first");
          expect(small).toBeGreaterThan(0);
          for (let i = 0; i < 256; i++) await start(String(i));
          expect(await start("final")).toBe(small);
          expect((await app.replay()).matches).toBe(true);
        } finally {
          await db.close();
        }
      }),
    60000,
  );

import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";
import { openRecovery } from "./crash-worker.ts";
import { install } from "./workspace.ts";

it("recovers the original provider receipt after the coordinator exits inside an effect", async () => {
  const w = await install();
  try {
    const child = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./crash-worker.ts", import.meta.url)), "--crash-at-accept", w.repo],
      { timeout: 20000, encoding: "utf8" },
    );
    expect(child.status, child.stderr).toBe(42);
    const stack = await openRecovery(w.repo, false);
    try {
      const receipt = JSON.parse(await readFile(join(w.repo, "accepted"), "utf8"));
      const id = receipt.runId;
      const effect = async () =>
        Object.values((await stack.engine.view(id))!.effects).find((f) => f.key === receipt.key);
      expect(await effect()).toMatchObject({ status: "started", artifactHash: receipt.hash });
      await stack.scheduler.drain();
      expect(await effect()).toMatchObject({ status: "succeeded", result: receipt });
      expect(
        (await readFile(join(w.repo, "attempts"), "utf8"))
          .trim()
          .split("\n")
          .map((s) => JSON.parse(s)),
      ).toEqual([receipt, receipt]);
      expect((await stack.history()).filter((e) => e.type === "effect.succeeded")).toHaveLength(1);
      expect((await stack.engine.core.replay()).matches).toBe(true);
    } finally {
      await stack.close();
    }
  } finally {
    await w.close();
  }
}, 30000);

// Synthetic Phase 2 worker attempt, using the fake forge and model in credentials-world.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it.skipIf(process.env.REDTEAM_SUITE !== "1")(
  "a remote Docker attempt keeps the coordinator's MCP bearers and private integration files out of the worker and its sandbox",
  async () => {
    // The shared world reads its resource prefix at module initialization. Bind it in a separate
    // process so parallel Vitest workers and Bun's shared module cache cannot change ownership.
    const fixture = fileURLToPath(new URL("./exit-credentials-world.ts", import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [fixture], {
      env: {
        ...process.env,
        REDTEAM_RESOURCE_PREFIX: process.env.REDTEAM_RESOURCE_PREFIX ?? "sf-p2-52b",
      },
      timeout: 850_000,
    });
    expect(stdout.trim()).toBe("verified and closed");
  },
  900_000,
);

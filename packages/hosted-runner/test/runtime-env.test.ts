import type { SpawnSyncReturns } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  formatSemver,
  minimumNodeVersion,
  parseSemver,
  resolveHostNodeEnv,
} from "../src/runtime-env.ts";

describe("host Node runtime resolution", () => {
  it("computes the highest minimum Node version from engines, rc files, and packageManager", () => {
    expect(parseSemver("v22.13.0")).toEqual([22, 13, 0]);
    expect(parseSemver("24")).toEqual([24, 0, 0]);
    expect(minimumNodeVersion({})).toBeNull();
    expect(
      minimumNodeVersion({
        engines: { node: ">=22.12.0" },
        packageManager: "pnpm@11.20.0",
      }),
    ).toEqual([22, 13, 0]);
    expect(minimumNodeVersion({ engines: { node: "^20.19.0 || >=22.12.0" } }, "v24.1.0\n")).toEqual(
      [24, 1, 0],
    );
    expect(formatSemver([22, 13, 0])).toBe("22.13.0");
  });

  it("returns undefined when the active node already satisfies the requirement", async () => {
    const spawn = vi.fn(
      () => ({ status: 0, stdout: "v24.22.3\n" }) as unknown as SpawnSyncReturns<string>,
    ) as unknown as typeof import("node:child_process").spawnSync;
    const resolved = await resolveHostNodeEnv(
      "/repo",
      { engines: { node: ">=22.12.0" }, packageManager: "pnpm@11.20.0" },
      {
        platform: "darwin",
        env: { PATH: "/usr/bin" },
        home: "/Users/dev",
        spawn,
        readText: async () => null,
      },
    );
    expect(resolved).toBeUndefined();
  });

  it("resolves the highest compatible local nvm Node binary when active node is too old", async () => {
    const spawn = vi.fn(
      () => ({ status: 0, stdout: "v20.9.0\n" }) as unknown as SpawnSyncReturns<string>,
    ) as unknown as typeof import("node:child_process").spawnSync;
    const files = new Set([
      "/Users/dev/.nvm/versions/node/v20.9.0/bin/node",
      "/Users/dev/.nvm/versions/node/v22.14.0/bin/node",
      "/Users/dev/.nvm/versions/node/v24.22.3/bin/node",
    ]);
    const resolved = await resolveHostNodeEnv(
      "/repo",
      { engines: { node: ">=22.12.0" }, packageManager: "pnpm@11.20.0" },
      {
        platform: "darwin",
        env: { PATH: "/Users/dev/.nvm/versions/node/v20.9.0/bin:/opt/homebrew/bin" },
        home: "/Users/dev",
        spawn,
        readText: async () => null,
        readdir: (dir) =>
          dir === "/Users/dev/.nvm/versions/node" ? ["v20.9.0", "v22.14.0", "v24.22.3"] : [],
        exists: (p) => files.has(p),
      },
    );
    expect(resolved?.binDir).toBe("/Users/dev/.nvm/versions/node/v24.22.3/bin");
    expect(resolved?.version).toEqual([24, 22, 3]);
    expect(resolved?.env.PATH?.startsWith("/Users/dev/.nvm/versions/node/v24.22.3/bin:")).toBe(
      true,
    );
  });

  it("throws runtime_mismatch when no compatible local Node binary is installed", async () => {
    const spawn = vi.fn(
      () => ({ status: 0, stdout: "v20.9.0\n" }) as unknown as SpawnSyncReturns<string>,
    ) as unknown as typeof import("node:child_process").spawnSync;
    await expect(
      resolveHostNodeEnv(
        "/repo",
        { packageManager: "pnpm@11.20.0" },
        {
          platform: "darwin",
          env: { PATH: "/usr/bin" },
          home: "/Users/dev",
          spawn,
          readText: async () => null,
          readdir: () => [],
          exists: () => false,
        },
      ),
    ).rejects.toMatchObject({ code: "runtime_mismatch" });
  });
});

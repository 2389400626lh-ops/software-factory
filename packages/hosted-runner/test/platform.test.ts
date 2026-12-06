import type { SpawnSyncReturns } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  buildSpawnSpec,
  detectCapabilities,
  detectIsolation,
  isWindows,
  probeTool,
  resolveExecutable,
  toDockerHostPath,
} from "../src/platform.ts";
import { isolationModes } from "../src/types.ts";

describe("platform helpers", () => {
  it("resolves executables on POSIX without altering command names", () => {
    expect(isWindows("linux")).toBe(false);
    expect(isWindows("darwin")).toBe(false);
    expect(isWindows("win32")).toBe(true);
    expect(resolveExecutable("claude", { platform: "linux" })).toBe("claude");
    expect(buildSpawnSpec("claude", ["--version"], { platform: "darwin" })).toEqual({
      command: "claude",
      args: ["--version"],
      viaShell: false,
    });
  });

  it("resolves Windows .exe ahead of .cmd shims and wraps .cmd via cmd.exe", () => {
    const files = new Set([
      "C:\\Program Files\\Git\\cmd\\git.exe",
      "C:\\Program Files\\Git\\cmd\\git.cmd",
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd",
    ]);
    const env = {
      PATH: '"C:\\Program Files\\Git\\cmd";C:\\Users\\dev\\AppData\\Roaming\\npm',
      PATHEXT: ".CMD;.EXE;.BAT",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
    };
    const exists = (p: string) => files.has(p);

    expect(resolveExecutable("git", { platform: "win32", env, exists })).toBe(
      "C:\\Program Files\\Git\\cmd\\git.exe",
    );
    expect(buildSpawnSpec("git", ["status"], { platform: "win32", env, exists })).toEqual({
      command: "C:\\Program Files\\Git\\cmd\\git.exe",
      args: ["status"],
      viaShell: false,
    });

    const spec = buildSpawnSpec("claude", ["-p", "--settings", '{"disableAllHooks":true}'], {
      platform: "win32",
      env,
      exists,
    });
    expect(spec.viaShell).toBe(true);
    expect(spec.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(spec.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(spec.args[3]).toContain("claude.cmd");
    expect(spec.args[3]).toContain("--settings");
  });

  it("rejects control characters when building Windows batch invocations", () => {
    const exists = (p: string) => p === "C:\\bin\\claude.cmd";
    const env = { PATH: "C:\\bin", PATHEXT: ".CMD" };
    expect(() =>
      buildSpawnSpec("claude", ["ok\nwhoami"], { platform: "win32", env, exists }),
    ).toThrow(/control character/i);
  });

  it("normalizes Docker host bind mount paths across POSIX and Windows", () => {
    expect(toDockerHostPath("C:\\Users\\dev\\repo\\", "win32")).toBe("C:/Users/dev/repo");
    expect(toDockerHostPath("C:\\", "win32")).toBe("C:/");
    expect(toDockerHostPath("/tmp/sf-repo", "linux")).toBe("/tmp/sf-repo");
  });

  it("selects isolation mode from explicit flag, env, and FACTORY_PREISOLATED", () => {
    expect(detectIsolation(undefined, {})).toBe(isolationModes[0]);
    expect(detectIsolation(undefined, { FACTORY_PREISOLATED: "1" })).toBe("preisolated");
    expect(detectIsolation(undefined, { FACTORY_PREISOLATED: "true" })).toBe("preisolated");
    expect(detectIsolation(undefined, { FACTORY_ISOLATION: "native" })).toBe("native");
    expect(detectIsolation(isolationModes[0], { FACTORY_PREISOLATED: "1" })).toBe(
      isolationModes[0],
    );
    expect(() => detectIsolation("bogus", {})).toThrow(/Invalid isolation mode/);
    expect(() => detectIsolation(undefined, { FACTORY_ISOLATION: "bogus" })).toThrow(
      /Invalid FACTORY_ISOLATION/,
    );
  });

  it("probes tools and detects capabilities with platform-aware spawn options", () => {
    const calls: Array<{
      command: string;
      args: readonly string[];
      verbatim?: boolean | undefined;
    }> = [];
    const spawn = vi.fn(
      (command: string, args?: readonly string[], opts?: Record<string, unknown>) => {
        calls.push({
          command,
          args: args ?? [],
          verbatim: opts?.windowsVerbatimArguments as boolean | undefined,
        });
        const ok = command.includes("claude") || command.endsWith("cmd.exe");
        return { status: ok ? 0 : 1 } as SpawnSyncReturns<Buffer>;
      },
    ) as unknown as typeof import("node:child_process").spawnSync;

    const env = { PATH: "C:\\npm", PATHEXT: ".CMD", ComSpec: "C:\\Windows\\System32\\cmd.exe" };
    const exists = (p: string) => p === "C:\\npm\\claude.cmd";

    expect(probeTool("claude", { platform: "win32", env, exists, spawn })).toBe(true);
    expect(calls[0]?.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(calls[0]?.verbatim).toBe(true);

    const caps = detectCapabilities({
      platform: "linux",
      spawn: vi.fn((cmd: string) => ({
        status: cmd === "claude" ? 0 : 1,
      })) as unknown as typeof import("node:child_process").spawnSync,
    });
    expect(caps).toEqual({ docker: false, claude: true, codex: false, os: "linux" });

    const dockerArgs: string[][] = [];
    expect(
      probeTool("docker", {
        platform: "darwin",
        spawn: vi.fn((_cmd: string, args?: readonly string[]) => {
          dockerArgs.push([...(args ?? [])]);
          return { status: 0 } as SpawnSyncReturns<Buffer>;
        }) as unknown as typeof import("node:child_process").spawnSync,
      }),
    ).toBe(true);
    expect(dockerArgs).toEqual([["info"]]);
  });
});

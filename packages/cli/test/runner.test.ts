import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Exec, isolationModes } from "@agentrail/hosted-runner";
import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { run } from "../src/main.ts";
import { runner } from "../src/runner.ts";
import { fileRunnerCredentialStore } from "../src/runner-auth.ts";

const [docker, native, preisolated] = isolationModes;
const origin = "https://runner.example.test";
function output() {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    cwd: process.cwd(),
    version: "1.2.3",
    env: {},
    out: (line: string) => lines.push(line),
    err: (line: string) => errors.push(line),
    // Never the machine's own saved runner credentials.
    credentials: fileRunnerCredentialStore({
      path: join(tmpdir(), `sf-runner-none-${process.pid}-${Math.random()}`, "c.json"),
    }),
  };
}

function command(argv: string[], io: Parameters<typeof runner>[1]) {
  const parsed = parseArgs(["runner", ...argv]);
  if (parsed.command !== "runner") throw new Error(JSON.stringify(parsed));
  return runner(parsed.args, io);
}

describe("factory runner", () => {
  it("serves dedicated help without consulting the environment", () => {
    for (const flag of ["--help", "help"]) {
      const help = run(["runner", flag], { cwd: process.cwd() });
      expect(help.code).toBe(0);
      expect(help.stdout).toContain("factory runner doctor");
      expect(help.stdout).not.toContain("factory worker");
    }
  });

  it("rejects flags that belong to other subcommands", () => {
    expect(parseArgs(["runner", "status", "--token", "test-token-unused"]).command).toBe("error");
    expect(parseArgs(["runner", "run", "--checks", "host", "--agent", "codex"]).command).toBe(
      "runner",
    );
    expect(parseArgs(["runner", "run", "--checks", "bogus"]).command).toBe("error");
    expect(parseArgs(["runner", "run", "--allow-baseline-failures"])).toMatchObject({
      command: "runner",
      args: { op: "run", baselineTolerance: true },
    });
    expect(parseArgs(["runner", "run"])).not.toHaveProperty("args.baselineTolerance");
  });

  it("reports the active mode, required tools and health check as JSON", async () => {
    const io = output();
    const requests: string[] = [];
    const fetchImpl: NonNullable<Parameters<typeof runner>[1]["fetch"]> = async (url) => {
      requests.push(String(url));
      return Response.json({ ok: true });
    };
    expect(
      await command(["doctor", "--url", origin, "--json"], {
        ...io,
        env: { FACTORY_PREISOLATED: "1" },
        probe: (tool) => tool === "git" || tool === "codex",
        fetch: fetchImpl,
      }),
    ).toBe(0);
    expect(requests).toEqual([`${origin}/healthz`]);
    expect(JSON.parse(io.lines.join(""))).toMatchObject({
      ok: true,
      isolation: preisolated,
      tools: { git: true, claude: false, codex: true, docker: false },
      health: { ok: true, status: 200 },
    });
  });

  it("prints remediation for missing tools required in the active mode", async () => {
    const io = output();
    expect(
      await command(["doctor"], {
        ...io,
        env: { FACTORY_ISOLATION: docker },
        probe: (tool) => tool === "claude",
      }),
    ).toBe(1);
    expect(io.lines.join("")).toContain("Install Git");
    expect(io.lines.join("")).toContain("Install Docker");
  });

  it("counts cached checkouts and resolves a relative cache directory", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "sf-runner-status-"));
    try {
      await mkdir(join(cwd, "cache", "owner", "project", ".git"), { recursive: true });
      await mkdir(join(cwd, "cache", "owner", "other"));
      const io = output();
      expect(
        await command(["status", "--workspace-dir=cache", "--json"], {
          ...io,
          cwd,
          env: { FACTORY_ISOLATION: native },
        }),
      ).toBe(0);
      expect(JSON.parse(io.lines.join(""))).toEqual({
        version: io.version,
        os: process.platform,
        arch: process.arch,
        isolation: native,
        workspaceDir: join(cwd, "cache"),
        cachedRepoCount: 1,
        credentials: [],
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("uses the claimed repository's cached checkout and fails a cache miss", async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "sf-runner-claim-"));
    try {
      const repoDir = join(workspaceDir, "owner", "cached");
      await mkdir(join(repoDir, ".git"), { recursive: true });
      const commands: string[][] = [];
      const exec: Exec = async (program, args, cwd) => {
        commands.push([program, ...args]);
        if (args[0] === "remote") {
          expect(cwd).toBe(repoDir);
          return "https://forge.example.test/owner/cached.git";
        }
        if (program === "claude") {
          return "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new\n";
        }
        if (args[0] === "rev-parse" || args[0] === "write-tree") return "a".repeat(40);
        if (args.includes("--binary")) return "test diff";
        return "";
      };
      for (const [name, summary] of [
        ["cached", "test diff"],
        ["missing", "clone_failed"],
      ]) {
        const reports: Record<string, unknown>[] = [];
        const action: NonNullable<Parameters<typeof runner>[1]["fetch"]> = async (url, init) => {
          const body = JSON.parse(String(init?.body));
          expect(init?.headers).toMatchObject({ authorization: "Bearer test-token-runner" });
          const endpoint = new URL(String(url)).pathname.split("/").at(-1);
          if (endpoint === "heartbeat") {
            expect(body.capabilities).toMatchObject({
              version: "1.2.3",
              arch: process.arch,
              isolation: preisolated,
            });
            return Response.json({ workspaceName: "Example" });
          }
          if (endpoint === "claim") {
            return Response.json({
              job: { runId: "test-run", revision: 1, repo: `owner/${name}`, title: "Test" },
            });
          }
          reports.push(body);
          return Response.json({ ok: true });
        };
        const io = output();
        expect(
          await command(["run", "--once", "--url", origin, "--poll-ms=1"], {
            ...io,
            exec,
            fetch: action,
            probe: (tool) => tool === "claude",
            env: {
              FACTORY_RUNNER_TOKEN: "test-token-runner",
              FACTORY_PREISOLATED: "1",
              FACTORY_WORKSPACE_DIR: workspaceDir,
            },
          }),
        ).toBe(0);
        expect(reports).toHaveLength(1);
        if (name === "cached")
          expect(reports[0]).toMatchObject({ outcome: "prepared", diff: summary });
        else expect(reports[0]).toMatchObject({ outcome: "failed", reasonCode: summary });
      }
      expect(commands.filter(([tool]) => tool === "claude")).toHaveLength(1);
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });
});

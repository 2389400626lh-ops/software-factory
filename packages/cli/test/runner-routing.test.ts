import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { runner } from "../src/runner.ts";

it("advertises connected cached checkouts only when the origin matches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-runner-routing-"));
  try {
    for (const repo of ["first", "second", "wrong", "private"])
      await mkdir(join(dir, "team", repo, ".git"), { recursive: true });
    const command = parseArgs(["runner", "run", "--once", "--url", "https://example.test"]);
    if (command.command !== "runner") throw Error("Expected runner");
    const claims: unknown[] = [];
    const visited: string[] = [];
    const result = await runner(command.args, {
      cwd: dir,
      version: "test",
      out: () => {},
      err: () => {},
      env: { FACTORY_RUNNER_TOKEN: "test-token-runner", FACTORY_WORKSPACE_DIR: dir },
      probe: () => true,
      exec: async (program, args, cwd) => {
        expect([program, ...args]).toEqual(["git", "remote", "get-url", "origin"]);
        visited.push(cwd);
        return (
          "https://example.test/team/" +
          (cwd.endsWith("wrong") ? "different" : cwd.endsWith("first") ? "FIRST" : "second") +
          ".git"
        );
      },
      fetch: async (url, init) => {
        if (String(url).endsWith("/heartbeat"))
          return Response.json({
            workspaceName: "Test",
            claimByRepo: true,
            repos: ["team/first", "team/wrong", "team/missing", "team/second"],
          });
        claims.push(JSON.parse(String(init?.body)));
        return Response.json({ job: null });
      },
    });
    expect(result).toBe(0);
    expect(claims).toEqual([{ repos: ["team/first", "team/second"] }]);
    expect(visited).toHaveLength(3);
    expect(visited).not.toContain(join(dir, "team", "private"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

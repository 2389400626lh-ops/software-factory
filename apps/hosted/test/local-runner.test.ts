import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunDetailResponse } from "@agentrail/contracts";
import { expect, it, vi } from "vitest";
import { type LocalRunnerView, runnerStatus } from "../src/model.ts";
import { runRunner } from "../src/runner-cli.ts";
import { execute, type Job } from "../src/runner-prepare.ts";
import { digest } from "../src/storage.ts";
import { type Fixture, fixture, model, repo } from "./fixture.ts";

type Client = ReturnType<Fixture["client"]>;
function enroll(c: Client, id: string) {
  return c.json<{
    runner: LocalRunnerView;
    token: string;
    setupCommand: string;
    setupCommands: Record<string, string>;
    enrollToken: string;
    enrollExpiresAt: string;
  }>("POST", `/api/hosted/workspaces/${id}/runners`, { name: "  laptop  " }, 201);
}
async function claim(f: Fixture, token: string) {
  const res = await send(f, token, "claim");
  expect(res.status).toBe(200);
  return ((await res.json()) as { job: Job | null }).job;
}
function send(f: Fixture, token: string, path: string, body: unknown = {}) {
  return fetch(`${f.origin}/api/hosted/runner/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
it("enrolls with a one-time token, enforces roles and host checks, and revokes immediately", async () => {
  const f = await fixture();
  try {
    const c = f.client();
    await c.register();
    const { id } = await c.workspace();
    const root = `/api/hosted/workspaces/${id}`,
      path = `${root}/runners`;
    const { runner, token, setupCommand, setupCommands, enrollToken, enrollExpiresAt } =
      await enroll(c, id);
    expect(/^sfe_[\w-]{43}$/.test(enrollToken)).toBe(true);
    expect(Date.parse(enrollExpiresAt)).toBeGreaterThan(Date.now());
    expect(runner).toMatchObject({
      name: "laptop",
      status: "pending",
      capabilities: { claude: false, docker: false, codex: false },
    });
    expect(/^sfr_[\w-]{43}$/.test(token)).toBe(true);
    expect(setupCommand).toBe(
      `curl -fsSL https://get.agentrail.co | sh -s -- --enroll ${f.origin} ${enrollToken} --service`,
    );
    expect(setupCommands).toEqual({
      unix: setupCommand,
      windows: `irm https://get.agentrail.co/install.ps1 | iex; factory runner enroll --url ${f.origin} --token ${enrollToken} && factory runner service install`,
      npx: `npx -y agentrail-cli runner enroll --url ${f.origin} --token ${enrollToken} && npx -y agentrail-cli runner run`,
      docker: `docker run -d --restart unless-stopped -e FACTORY_URL=${f.origin} -e FACTORY_ENROLL_TOKEN=${enrollToken} ghcr.io/agentrail-co/factory-runner`,
      macAppUrl: `agentrail://connect-runner?url=${encodeURIComponent(f.origin)}&token=${encodeURIComponent(enrollToken)}`,
    });
    for (const command of Object.values(setupCommands)) {
      expect(/git clone|--repo-dir|sfr_|[\r\n]/.test(command)).toBe(false);
    }
    const db = await readFile(join(f.dir, "catalog.sqlite"));
    expect(db.includes(token)).toBe(false);
    expect(db.includes(digest(token))).toBe(true);
    const list = await c.json("GET", path);
    expect(list).toEqual({ runners: [runner] });
    expect(JSON.stringify(list).includes(token)).toBe(false);
    expect(JSON.stringify(list).includes(enrollToken)).toBe(false);
    for (const role of ["viewer", "reviewer", "maintainer"]) {
      const other = f.client(),
        email = `${role}@example.test`;
      await other.register(email);
      await c.json("POST", `${root}/members`, { email, role }, 201);
      await other.json("GET", path);
      if (role === "maintainer") {
        const row = await enroll(other, id);
        await other.json("DELETE", `${path}/${row.runner.id}`);
      } else {
        await other.json("POST", path, { name: "bad" }, 403);
        await other.json("DELETE", `${path}/${runner.id}`, undefined, 403);
      }
    }
    expect(
      (await c.request("POST", path, { name: "csrf" }, { origin: "https://other.test" })).status,
    ).toBe(403);
    const heartbeat = "/api/hosted/runner/heartbeat";
    expect((await c.request("POST", heartbeat, {})).status).toBe(401);
    expect(
      (
        await f.app.fetch(
          new Request(f.origin + heartbeat, {
            method: "POST",
            headers: { host: "other.test", authorization: `Bearer ${token}` },
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (await send(f, token, "heartbeat", { capabilities: { claude: true, os: "linux" } })).status,
    ).toBe(200);
    expect(
      (
        await c.json<{ activeWorkspace: { onlineRunnerCount: number } }>(
          "GET",
          "/api/hosted/session",
        )
      ).activeWorkspace.onlineRunnerCount,
    ).toBe(1);
    expect(
      runnerStatus({
        ...runner,
        tokenHash: "",
        lastSeenAt: new Date(Date.now() - 46000).toISOString(),
      }),
    ).toBe("offline");
    await c.json("DELETE", `${path}/${runner.id}`);
    for (const action of ["claim", "heartbeat", "report"])
      expect((await send(f, token, action)).status).toBe(401);
  } finally {
    await f.close();
  }
});

it("binds the claimed revision and artifact to its workspace and completes a keyless local run", async () => {
  const f = await fixture();
  try {
    const c = f.client();
    await c.register();
    const w = await c.workspace(),
      root = `/api/hosted/workspaces/${w.id}`;
    await c.json("POST", `${root}/repos`, repo, 201);
    const { token } = await enroll(c, w.id),
      competitor = await enroll(c, w.id);
    const b = f.client();
    await b.register("b@example.test");
    const wb = await b.workspace("Other");
    const foreign = await enroll(b, wb.id);
    const form = { title: "Revise the readme", repo: repo.fullName };
    await send(f, token, "heartbeat", { capabilities: { claude: true } });
    await c.json("POST", "/api/v0/estimate", form);
    const { runId } = await c.json<{ runId: string }>("POST", "/api/v0/work-items", form, 202),
      path = `/api/v0/runs/${runId}`;
    expect(await (await send(f, foreign.token, "claim")).json()).toEqual({ job: null });
    const tokens = [token, competitor.token],
      results = await Promise.all(tokens.map((t) => claim(f, t)));
    expect(results.filter(Boolean)).toHaveLength(1);
    const claimant = results[0] ? token : competitor.token,
      other = results[0] ? competitor.token : token;
    expect(results.find(Boolean)).toMatchObject({
      runId,
      revision: 1,
      title: form.title,
      repo: form.repo,
    });
    const diff =
      "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new\n";
    const report = {
      runId,
      revision: 1,
      outcome: "prepared",
      diff,
      summary: "Readme update",
      evidence: { tests: "Ran project checks successfully." },
    };
    for (const t of [foreign.token, other])
      expect((await send(f, t, "report", report)).status).toBe(409);
    expect((await send(f, claimant, "report", { ...report, revision: 2 })).status).toBe(409);
    expect((await send(f, claimant, "report", { ...report, diff: " " })).status).toBe(400);
    expect(
      (await send(f, claimant, "report", { ...report, diff: "é".repeat(1024 * 1024 + 1) })).status,
    ).toBe(400);
    expect((await send(f, claimant, "report", report)).status).toBe(200);
    expect((await send(f, claimant, "report", report)).status).toBe(409);
    const detail = await c.json<RunDetailResponse>("GET", path),
      approval = detail.approvals![0]!;
    expect(detail.run.status).toBe("awaiting_approval");
    expect(JSON.stringify(await c.json("GET", "/api/v0/inbox"))).toContain(runId);
    expect(approval.bindsTo).toContainEqual({ name: "change", hash: digest(diff) });
    expect(await (await c.request("GET", `/api/v0/blobs/${digest(diff)}`)).text()).toBe(diff);
    await c.json(
      "POST",
      `${path}/actions`,
      {
        kind: "decide",
        decision: "approve",
        approvalId: approval.approvalId,
        bindsTo: approval.bindsTo,
      },
      202,
    );
    let status = detail.run.status;
    for (let i = 0; i < 100 && status !== "succeeded"; i++) {
      await new Promise((r) => setTimeout(r, 10));
      status = (await c.json<RunDetailResponse>("GET", path)).run.status;
    }
    expect(status).toBe("succeeded");
  } finally {
    await f.close();
  }
});

it("verifies setup tokens and queues BYO work before a runner connects", async () => {
  const f = await fixture({ executorMode: "byo_worker" });
  try {
    const c = f.client();
    await c.register();
    const w = await c.workspace(),
      root = `/api/hosted/workspaces/${w.id}`;
    const { key } = await c.json<{ key: { id: string } }>("PUT", `${root}/model-keys`, {
      ...model,
      secret: "sk-ant-oat01-test-token-example",
      authKind: "subscription",
    });
    await c.json("POST", `${root}/model-keys/${key.id}/verify`, {});
    await c.json("POST", `${root}/repos`, repo, 201);
    const { runId } = await c.json<{ runId: string }>(
      "POST",
      "/api/v0/work-items",
      { title: "Preview runner" },
      202,
    );
    const path = `/api/v0/runs/${runId}`,
      { token } = await enroll(c, w.id);
    const caps = { docker: false, claude: true, codex: false };
    await runRunner(
      { url: f.origin, token, once: true, dryRun: true },
      { capabilities: caps, log: () => {} },
    );
    const detail = await c.json<RunDetailResponse>("GET", path),
      approval = detail.approvals![0]!;
    await c.json(
      "POST",
      `${path}/actions`,
      {
        kind: "decide",
        decision: "request_changes",
        comment: "Add more detail",
        approvalId: approval.approvalId,
        bindsTo: approval.bindsTo,
      },
      202,
    );
    const job = await claim(f, token);
    expect(job).toMatchObject({ runId, revision: 2, feedback: "Add more detail" });
    expect(
      (
        await send(f, token, "report", {
          runId,
          revision: 2,
          outcome: "failed",
          error: "test-token-sensitive-detail",
        })
      ).status,
    ).toBe(200);
    const result = await c.json<RunDetailResponse>("GET", path);
    expect(result.run.status).toBe("failed");
    expect(JSON.stringify(result)).not.toContain("test-token-sensitive-detail");
  } finally {
    await f.close();
  }
});

it("prepares a real git diff in a temporary clone and leaves the operator checkout intact", async () => {
  const f = await fixture(),
    dir = join(f.dir, "checkout"),
    signal = new AbortController().signal;
  try {
    await mkdir(dir);
    const git = (...args: string[]) => execute("git", args, dir, signal);
    await git("init");
    await git("remote", "add", "origin", "https://example.test/acme/service.git");
    await writeFile(join(dir, "README.md"), "old\n");
    await writeFile(join(dir, "package.json"), JSON.stringify({ scripts: { test: "echo tests" } }));
    await git("add", ".");
    await git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "-m",
      "Initial",
    );
    const c = f.client();
    await c.register();
    const w = await c.workspace();
    const { token } = await enroll(c, w.id);
    await send(f, token, "heartbeat", { capabilities: { claude: true } });
    await c.json("POST", `/api/hosted/workspaces/${w.id}/repos`, repo, 201);
    const { runId } = await c.json<{ runId: string }>(
      "POST",
      "/api/v0/work-items",
      { title: "Update readme" },
      202,
    );
    let checked = false;
    await runRunner(
      { url: f.origin, token, repoDir: dir, once: true },
      {
        capabilities: { claude: true, docker: true, codex: false },
        log: () => {},
        exec: (program, ...args) => {
          if (program === "docker") {
            expect(args[0].at(-1)).toBe("test");
            expect(args[0]).toContain("none");
            checked = true;
            return Promise.resolve("");
          }
          return program === "claude"
            ? Promise.resolve(
                "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new\n",
              )
            : execute(program, ...args);
        },
      },
    );
    const detail = await c.json<RunDetailResponse>("GET", `/api/v0/runs/${runId}`);
    expect(detail.run.status).toBe("awaiting_approval");
    expect(checked).toBe(true);
    expect(await readFile(join(dir, "README.md"), "utf8")).toBe("old\n");
  } finally {
    await f.close();
  }
});

it("reassigns an expired lease and requires a different eligible reviewer in a shared workspace", async () => {
  const f = await fixture();
  try {
    const c = f.client(),
      reviewer = f.client();
    await c.register();
    const w = await c.workspace();
    const root = `/api/hosted/workspaces/${w.id}`,
      email = "second@example.test";
    await reviewer.register(email);
    await c.json("POST", `${root}/members`, { email, role: "reviewer" }, 201);
    await reviewer.json("POST", `${root}/select`, {});
    await c.json("POST", `${root}/repos`, repo, 201);
    const first = await enroll(c, w.id),
      second = await enroll(c, w.id);
    await send(f, first.token, "heartbeat", { capabilities: { codex: true } });
    const { runId } = await c.json<{ runId: string }>(
      "POST",
      "/api/v0/work-items",
      { title: "Use local credentials" },
      202,
    );
    expect(await claim(f, first.token)).toMatchObject({ runId, revision: 1 });
    const expired = Date.now() + 6 * 60_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => expired);
    try {
      expect(await claim(f, second.token)).toMatchObject({ runId, revision: 1 });
      const report = {
        runId,
        revision: 1,
        outcome: "prepared",
        diff: "+patch",
        summary: "Updated.",
      };
      expect((await send(f, first.token, "report", report)).status).toBe(409);
      expect((await send(f, second.token, "report", report)).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
    const path = `/api/v0/runs/${runId}`;
    expect((await c.json<RunDetailResponse>("GET", path)).approvals?.[0]?.viewer.canDecide).toBe(
      false,
    );
    expect(
      (await reviewer.json<RunDetailResponse>("GET", path)).approvals?.[0]?.viewer.canDecide,
    ).toBe(true);
  } finally {
    await f.close();
  }
});

it("stores optional heartbeat metadata through legacy updates and rejects invalid fields", async () => {
  const f = await fixture();
  try {
    const c = f.client();
    await c.register();
    const { id } = await c.workspace();
    const { token } = await enroll(c, id);
    const metadata = { version: "0.1.0", arch: "arm64", libc: "musl", isolation: "preisolated" };
    expect((await send(f, token, "heartbeat", { capabilities: metadata })).status).toBe(200);
    expect((await send(f, token, "heartbeat", { capabilities: { claude: true } })).status).toBe(
      200,
    );
    for (const invalid of [
      { isolation: "invalid" },
      { arch: [] },
      { libc: " " },
      { version: "1".repeat(100) },
    ]) {
      expect(
        (await send(f, token, "heartbeat", { capabilities: { claude: false, ...invalid } })).status,
      ).toBe(400);
    }
    const result = await c.json<{ runners: LocalRunnerView[] }>(
      "GET",
      `/api/hosted/workspaces/${id}/runners`,
    );
    expect(result.runners[0]?.capabilities).toEqual({
      ...metadata,
      claude: true,
      docker: false,
      codex: false,
    });
  } finally {
    await f.close();
  }
});

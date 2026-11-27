import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type GitProxy, gitChangeHash, type IntegrationRequest } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeGitProxy } from "../../agent-stage/test/fake-git-proxy.ts";
import { findFactoryNet, superviseGitProxy } from "../../cli/src/up-git-proxy.ts";
import {
  crossProcessHarness,
  factoryNetBinary,
  SLUG,
} from "../../cli/test/serve-workers/support.ts";
import { createGitBranchIntegrator } from "../src/index.ts";

const run = promisify(execFile);
const runId = "run-integrator";
const stage = { id: "partitioned", attempt: 1 };
const ref = (name: string) => `refs/heads/factory/${runId}/${name}`;
const targetRef = ref(stage.id);
const credential = async () => ({
  ok: true as const,
  value: { token: "test-token-integrator", expiresAt: Date.now() + 600_000 },
});
const git = async (cwd: string, ...args: string[]) =>
  (
    await run("git", args, {
      cwd,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Test",
        GIT_COMMITTER_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    })
  ).stdout.trim();

async function partitions(bare: string, dir: string, repo = "owner/project") {
  const work = join(dir, "work");
  await git(dir, "clone", "--template=", bare, work);
  const baseSha = await git(work, "rev-parse", "HEAD");
  const request: IntegrationRequest = {
    runId,
    stage,
    integrationId: "integration-1",
    repo,
    baseRef: "main",
    baseSha,
    targetRef,
    output: "change",
    branches: [],
  };
  return {
    request,
    work,
    async branch(n: number, edit: (work: string) => Promise<unknown>) {
      await git(work, "switch", "--detach", baseSha);
      await edit(work);
      await git(work, "add", "-A");
      await git(work, "commit", "-m", `Partition ${n}`);
      const headSha = await git(work, "rev-parse", "HEAD");
      const branch = `b${n}`;
      const change = { repo, baseRef: request.baseRef, baseSha, headSha, ref: ref(branch) };
      await git(work, "push", "origin", `HEAD:${change.ref}`);
      request.branches.push({
        branch,
        partition: `partition_${n}`,
        change: { name: "change", type: "git/change", hash: gitChangeHash(change), git: change },
      });
      return headSha;
    },
  };
}

const cleanPartitions = async (fixture: Awaited<ReturnType<typeof partitions>>) => [
  await fixture.branch(1, (work) => writeFile(join(work, "first.txt"), "first\n")),
  await fixture.branch(2, (work) => writeFile(join(work, "second.txt"), "second\n")),
];

function integrator(proxy: GitProxy, upstream: string, scratchDir: string) {
  return createGitBranchIntegrator({
    proxy,
    cloneUrl: () => upstream,
    gitCredential: credential,
    scratchDir,
  });
}

function merged(result: Awaited<ReturnType<ReturnType<typeof integrator>["integrate"]>>) {
  expect(result).toMatchObject({ ok: true, value: { outcome: "merged" } });
  if (!result.ok || result.value.outcome !== "merged") throw new Error("expected a merge");
  return result.value.change;
}

describe("git branch integration", () => {
  let dir: string;
  let bare: string;
  let scratch: string;
  let proxy: Awaited<ReturnType<typeof startFakeGitProxy>>;
  let fixture: Awaited<ReturnType<typeof partitions>>;
  const upstream = "https://example.invalid/owner/project.git";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sf-p2-37b-test-"));
    bare = join(dir, "repo.git");
    scratch = join(dir, "scratch");
    await mkdir(scratch);
    await git(dir, "init", "--bare", "--template=", "-b", "main", bare);
    const seed = join(dir, "seed");
    await git(dir, "init", "--template=", "-b", "main", seed);
    await writeFile(join(seed, "README.md"), "base\n");
    await git(seed, "add", "README.md");
    await git(seed, "commit", "-m", "Base");
    await git(seed, "push", bare, "main");
    fixture = await partitions(bare, dir);
    proxy = await startFakeGitProxy(bare);
  }, 30_000);

  afterEach(async () => {
    try {
      await proxy?.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  const integrate = () =>
    integrator(proxy, upstream, scratch).integrate(fixture.request, AbortSignal.timeout(30_000));
  const target = () => git(bare, "rev-parse", "--verify", targetRef);

  it("merges two pinned commits in order and pushes only the fanout ref", async () => {
    const [first, second] = await cleanPartitions(fixture);
    const change = merged(await integrate());
    expect(change).toMatchObject({
      name: fixture.request.output,
      git: { ref: targetRef, baseSha: fixture.request.baseSha },
    });
    expect(change.hash).toBe(gitChangeHash(change.git));
    expect(await target()).toBe(change.git.headSha);
    const [firstMerge, secondParent] = (
      await git(bare, "show", "-s", "--format=%P", targetRef)
    ).split(" ");
    expect(secondParent).toBe(second);
    expect(await git(bare, "show", "-s", "--format=%P", firstMerge as string)).toBe(
      `${fixture.request.baseSha} ${first}`,
    );
    expect(
      await git(
        bare,
        "log",
        "--first-parent",
        "-2",
        "--format=%(trailers:key=Signed-off-by,valueonly)",
        targetRef,
      ),
    ).toMatch(/^Factory <factory@localhost>\n+Factory <factory@localhost>$/);
    expect(await git(bare, "ls-tree", "--name-only", targetRef)).toBe(
      "README.md\nfirst.txt\nsecond.txt",
    );
    expect(proxy.opened).toMatchObject([{ reach: "loopback", upstream, pushRefs: [targetRef] }]);
    expect(await proxy.pushes("gs_1")).toMatchObject({
      ok: true,
      value: [{ ref: targetRef, newSha: change.git.headSha, accepted: true }],
    });
    expect([...proxy.closed]).toEqual(["gs_1"]);
    expect(await readdir(scratch)).toEqual([]);
  }, 30_000);

  it("reports conflict paths with unusual characters and leaves the fanout ref absent", async () => {
    const path = "same\tfile\nname.txt";
    await fixture.branch(1, (work) => writeFile(join(work, path), "first\n"));
    await fixture.branch(2, (work) => writeFile(join(work, path), "second\n"));
    expect(await integrate()).toEqual({
      ok: true,
      value: { outcome: "conflict", conflictPaths: [path] },
    });
    await expect(target()).rejects.toThrow();
    expect(await proxy.pushes("gs_1")).toEqual({ ok: true, value: [] });
    expect([...proxy.closed]).toEqual(["gs_1"]);
    expect(await readdir(scratch)).toEqual([]);
  }, 30_000);

  it("recovers a lost answer with a fresh integrator and no second push", async () => {
    await cleanPartitions(fixture);
    const lost = await integrate();
    merged(lost);
    // Resumed delivery can rebuild from the target even if a partition ref is gone.
    await git(bare, "update-ref", "-d", ref("b1"));
    expect(await integrate()).toEqual(lost);
    expect(await proxy.pushes("gs_2")).toEqual({ ok: true, value: [] });
    // The scheduler assigns a new timer ID to its retry after a transport error.
    fixture.request.integrationId = "integration-2";
    expect(await integrate()).toEqual(lost);
    expect(await proxy.pushes("gs_3")).toEqual({ ok: true, value: [] });
  }, 30_000);

  it("keeps the recorded base when main advances", async () => {
    await cleanPartitions(fixture);
    await git(fixture.work, "switch", "main");
    await writeFile(join(fixture.work, "base-moved.txt"), "new main\n");
    await git(fixture.work, "add", "-A");
    await git(fixture.work, "commit", "-m", "Move main");
    await git(fixture.work, "push", "origin", "main");
    const moved = await git(bare, "rev-parse", "main");
    const change = merged(await integrate());
    expect(change.git.baseSha).toBe(fixture.request.baseSha);
    expect(await git(bare, "merge-base", moved, targetRef)).toBe(fixture.request.baseSha);
    expect(await git(bare, "ls-tree", "--name-only", targetRef)).not.toContain("base-moved.txt");
  }, 30_000);

  it.each(["symlink", "submodule"])(
    "refuses a %s before pushing",
    async (kind) => {
      await fixture.branch(1, (work) =>
        kind === "symlink"
          ? symlink("README.md", join(work, "unsafe"))
          : git(work, "clone", "--template=", bare, join(work, "unsafe")),
      );
      await fixture.branch(2, (work) => writeFile(join(work, "second.txt"), "second\n"));
      expect(await integrate()).toMatchObject({
        ok: false,
        error: { code: "unsupported_git_entry", retryable: false },
      });
      await expect(target()).rejects.toThrow();
      expect(await proxy.pushes("gs_1")).toEqual({ ok: true, value: [] });
      expect(await readdir(scratch)).toEqual([]);
    },
    30_000,
  );
});

const hasFactoryNet =
  findFactoryNet(process.env) !== undefined || spawnSync("go", ["version"]).status === 0;

(hasFactoryNet ? it : it.skip)(
  "integrates and recovers through the factory-net git proxy binary",
  async () => {
    const binary = await factoryNetBinary();
    if (!binary) throw new Error("factory-net is unavailable");
    const harness = await crossProcessHarness({ shortPaths: true });
    try {
      const fixture = await partitions(harness.forge.bare, harness.dir, SLUG);
      await cleanPartitions(fixture);
      const started = await superviseGitProxy({ binary, args: ["--git-port", "0"] });
      if (!started.ok) throw new Error(started.error.message);
      try {
        const { proxy } = started.value;
        const sessions: string[] = [];
        const track = {
          ...proxy,
          async open(request: Parameters<GitProxy["open"]>[0]) {
            const result = await proxy.open(request);
            if (result.ok) sessions.push(result.value.id);
            return result;
          },
        };
        const integrate = () =>
          integrator(track, harness.forgeHttp, harness.dir).integrate(
            fixture.request,
            AbortSignal.timeout(30_000),
          );
        const first = await integrate();
        const change = merged(first);
        expect(await git(harness.forge.bare, "rev-parse", targetRef)).toBe(change.git.headSha);
        const [pushed] = sessions;
        expect(await proxy.pushes(pushed as string)).toMatchObject({
          ok: true,
          value: [{ ref: targetRef, newSha: change.git.headSha, accepted: true }],
        });
        expect(await integrate()).toEqual(first);
        expect(sessions).toHaveLength(2);
        expect(await proxy.pushes(sessions[1] as string)).toEqual({ ok: true, value: [] });
      } finally {
        await started.value.close();
      }
    } finally {
      await harness.close();
    }
  },
  600_000,
);

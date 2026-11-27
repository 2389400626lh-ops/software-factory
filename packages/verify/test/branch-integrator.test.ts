import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createDiffLimitsEvaluator } from "@agentrail/gates";
import { type GitProxy, gitChangeHash, type IntegrationRequest } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeGitProxy } from "../../agent-stage/test/fake-git-proxy.ts";
import { createGitBranchIntegrator, sweepGitIntegrationScratch } from "../src/branch-integrator.ts";
import { createGatePassRunner, directoryBlobStore, gitChangeSource } from "../src/index.ts";
import {
  hasFactoryNet,
  serveIntegrationUpstream,
  withFactoryNetProxy,
} from "./branch-integrator-proxy.ts";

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
    cacheDir: scratchDir,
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
  const cachePath = async () => {
    const cache = (await readdir(scratch, { withFileTypes: true })).find(
      (entry) => entry.isDirectory() && /^repo-.+\.git$/.test(entry.name),
    );
    if (!cache) throw new Error("missing bare cache");
    return join(scratch, cache.name);
  };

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
    expect(
      (await readdir(scratch)).filter((name) => name.startsWith("factory-integrate-")),
    ).toEqual([]);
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
    expect(
      (await readdir(scratch)).filter((name) => name.startsWith("factory-integrate-")),
    ).toEqual([]);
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

  it("merges two partitions with an untouched symlink and gitlink in the base", async () => {
    await git(fixture.work, "switch", "main");
    await mkdir(join(fixture.work, "docs"));
    await symlink("../README.md", join(fixture.work, "docs/README.md"));
    await git(fixture.work, "add", "docs/README.md");
    await git(
      fixture.work,
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${fixture.request.baseSha},vendor`,
    );
    await git(fixture.work, "commit", "-m", "Add untouched links to base");
    await git(fixture.work, "push", "origin", "main");
    fixture = await partitions(bare, await mkdtemp(join(dir, "linked-")));
    await cleanPartitions(fixture);
    const change = merged(await integrate());
    expect(await git(bare, "ls-tree", "-r", targetRef, "docs", "vendor")).toMatch(
      /^120000 blob [a-f0-9]+\tdocs\/README.md\n160000 commit [a-f0-9]+\tvendor$/,
    );
    const record = vi.fn(async () => ({ ok: true as const, value: undefined }));
    const runner = createGatePassRunner({
      changes: gitChangeSource({ cloneUrl: () => bare, cacheDir: join(dir, "gate-cache") }),
      plan: async () => ({
        ok: true,
        value: {
          gates: {
            diff: { kind: "builtin.diff_limits", max_files: 1, enforcement: "hard_mandatory" },
          },
          runners: {},
        },
      }),
      runEvents: async () => [],
      record,
      blobs: directoryBlobStore(join(dir, "blobs")),
      evaluators: [createDiffLimitsEvaluator()],
    });
    const pass = await runner.run(
      {
        runId,
        stage,
        passId: "merged-diff",
        change,
        gates: ["diff"],
        workItem: {
          id: "w_1",
          title: "Add partition files",
          source: { type: "manual" },
          requester: { kind: "user", id: "test-requester" },
          domain: "software",
          createdAt: "2026-11-27T00:00:00.000Z",
        },
      },
      AbortSignal.timeout(30_000),
    );
    // Each partition changes one file. The limit only fails on the combined artifact.
    expect(pass).toMatchObject({ ok: true, value: { outcome: "failed" } });
    expect(record).toHaveBeenCalledWith(runId, [
      expect.objectContaining({
        type: "gate.result_recorded",
        payload: expect.objectContaining({ artifactHash: change.hash, result: "fail" }),
      }),
    ]);
  }, 30_000);

  it("merges a clean tree whose recursive listing exceeds 16 MiB", async () => {
    const blob = await git(bare, "rev-parse", "main:README.md");
    const entries = Array.from(
      { length: 60_000 },
      (_, n) => `100644 blob ${blob}\t${"x".repeat(230)}${n}.txt\n`,
    ).join("");
    expect(Buffer.byteLength(entries)).toBeGreaterThan(16 * 1024 * 1024);
    const treeWith = async (extra: string) => {
      const proc = run("git", ["mktree"], { cwd: bare });
      proc.child.stdin?.end(extra + entries);
      return (await proc).stdout.trim();
    };
    const base = await git(bare, "commit-tree", await treeWith(""), "-m", "Large base");
    fixture.request.baseSha = base;
    for (const branch of ["b1", "b2"]) {
      const extra = `100644 blob ${blob}\t${branch}.txt\n`;
      const head = await git(bare, "commit-tree", await treeWith(extra), "-p", base, "-m", branch);
      const change = {
        repo: fixture.request.repo,
        baseRef: "main",
        baseSha: base,
        headSha: head,
        ref: ref(branch),
      };
      await git(bare, "update-ref", change.ref, head);
      fixture.request.branches.push({
        branch,
        partition: branch,
        change: { name: "change", type: "git/change", hash: gitChangeHash(change), git: change },
      });
    }
    merged(await integrate());
    expect(await git(bare, "show", `${targetRef}:b1.txt`)).toBe("base");
    expect(await git(bare, "show", `${targetRef}:b2.txt`)).toBe("base");
  }, 60_000);

  it("uses cached pinned commits across instances and fetches new partition heads", async () => {
    const [first] = await cleanPartitions(fixture);
    if (!first) throw new Error("missing partition head");
    merged(await integrate());
    // The first pinned object is no longer available anywhere on the forge.
    await git(bare, "update-ref", "-d", targetRef);
    await git(bare, "update-ref", "-d", ref("b1"));
    await git(bare, "reflog", "expire", "--expire=now", "--all");
    await git(bare, "gc", "--prune=now");
    await expect(git(bare, "cat-file", "-t", first)).rejects.toThrow();
    const original = fixture.request.branches[0];
    if (!original) throw new Error("missing partition");
    const next = await fixture.branch(3, (work) => writeFile(join(work, "third.txt"), "third"));
    fixture.request.branches = [original, ...fixture.request.branches.slice(-1)];
    fixture.request.integrationId = "integration-2";
    merged(await integrate());
    expect(await git(bare, "show", `${targetRef}:first.txt`)).toBe("first");
    expect(await git(bare, "show", "-s", "--format=%P", targetRef)).toContain(next);
  }, 30_000);

  it("keeps the proxy session open for the full integration budget", async () => {
    await cleanPartitions(fixture);
    const stop = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const before = Date.now();
      merged(await integrator(proxy, upstream, scratch).integrate(fixture.request, stop));
      const session = proxy.opened[0];
      if (!session) throw new Error("missing session");
      const budget = timeout.mock.calls[0]?.[0];
      if (!budget) throw new Error("missing integration budget");
      expect(session.expiresAt).toBeGreaterThanOrEqual(before + budget);
    } finally {
      timeout.mockRestore();
    }
  }, 30_000);

  it("recovers an integration fetch after a stale ref lock is swept at startup", async () => {
    await fixture.branch(1, (work) => writeFile(join(work, "first.txt"), "initial"));
    merged(await integrate());
    const lock = join(await cachePath(), `refs/factory-cache/remote/${ref("b1")}.lock`);
    await writeFile(lock, "");

    await git(bare, "update-ref", "-d", ref("b1"));
    fixture.request.branches = [];
    fixture.request.integrationId = "integration-2";
    await fixture.branch(1, (work) => writeFile(join(work, "first.txt"), "retried"));

    await sweepGitIntegrationScratch(scratch);
    merged(await integrate());
    await expect(readFile(lock)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await git(bare, "show", `${targetRef}:first.txt`)).toBe("retried");
  }, 30_000);

  it("prunes packed and loose cache refs for confirmed finished runs", async () => {
    const head = await fixture.branch(1, (work) => writeFile(join(work, "first.txt"), "first"));
    merged(await integrate());
    const cache = await cachePath();
    const retained = [
      `refs/factory-cache/commits/${head}`,
      `refs/factory-cache/runs/active/commits/${head}`,
      "refs/factory-cache/remote/refs/heads/factory/unknown/b1",
      "refs/heads/unrelated",
    ].sort();
    for (const ref of retained) await git(cache, "update-ref", ref, head);
    await git(cache, "pack-refs", "--all");
    await git(
      cache,
      "update-ref",
      `refs/factory-cache/remote/${ref("b1")}`,
      fixture.request.baseSha,
    );
    await writeFile(join(cache, "packed-refs.lock"), "");

    await sweepGitIntegrationScratch(scratch, async (id) => id === runId);

    expect((await git(cache, "for-each-ref", "--format=%(refname)")).split("\n")).toEqual(retained);
  }, 30_000);

  it("creates the state directory before integrating", async () => {
    await cleanPartitions(fixture);
    await rm(scratch, { recursive: true });
    merged(await integrate());
    expect(
      (await readdir(scratch)).filter((name) => name.startsWith("factory-integrate-")),
    ).toEqual([]);
  }, 30_000);

  it("sweeps abandoned scratch directories and keeps the cache and unrelated entries", async () => {
    await cleanPartitions(fixture);
    merged(await integrate());
    const stale = await mkdtemp(join(scratch, "factory-integrate-"));
    const kept = join(scratch, "keep");
    const outside = await mkdtemp(join(dir, "outside-"));
    await writeFile(kept, "keep");
    await writeFile(join(outside, "keep.lock"), "keep");
    await symlink(outside, join(scratch, "factory-integrate-link"));
    const cache = await cachePath();
    await symlink(outside, join(cache, "outside"));
    await symlink(outside, join(scratch, "repo-outside.git"));
    await sweepGitIntegrationScratch(scratch);
    expect(await cachePath()).toBe(cache);
    expect(await readdir(scratch)).not.toContain(stale.slice(scratch.length + 1));
    expect(await readFile(kept, "utf8")).toBe("keep");
    expect(await readdir(outside)).toEqual(["keep.lock"]);
  }, 30_000);

  it("replaces a previously published merge for a new id and never replays a stale push", async () => {
    await cleanPartitions(fixture);
    const original = { ...fixture.request, branches: [...fixture.request.branches] };
    const first = merged(await integrate());
    await fixture.branch(3, (work) => writeFile(join(work, "redone.txt"), "redone"));
    fixture.request.branches = fixture.request.branches.slice(-1);
    fixture.request.integrationId = "integration-2";

    const second = merged(await integrate());
    expect(second.git.headSha).not.toBe(first.git.headSha);
    expect(await target()).toBe(second.git.headSha);
    expect(
      merged(
        await integrator(proxy, upstream, scratch).integrate(original, AbortSignal.timeout(30_000)),
      ),
    ).toEqual(first);
    expect(await target()).toBe(second.git.headSha);
  }, 30_000);

  it("reconciles a landed push with no response before processing a newer integration", async () => {
    await cleanPartitions(fixture);
    const original = { ...fixture.request, branches: [...fixture.request.branches] };
    const unreliable: GitProxy = {
      ...proxy,
      async open(request) {
        const session = await proxy.open(request);
        if (!session.ok) return session;
        const server = await serveIntegrationUpstream("/integration.git", session.value.remoteUrl, {
          losePushReply: true,
        });
        lossyServer = server;
        return { ok: true, value: { ...session.value, remoteUrl: server.url } };
      },
    };
    let lossyServer: Awaited<ReturnType<typeof serveIntegrationUpstream>> | undefined;
    try {
      const result = await integrator(unreliable, upstream, scratch).integrate(
        original,
        AbortSignal.timeout(30_000),
      );
      expect(result).toMatchObject({ ok: false, error: { code: "push_failed", retryable: true } });
      const landed = await target();
      await fixture.branch(3, (work) => writeFile(join(work, "newer.txt"), "newer"));
      fixture.request.branches = fixture.request.branches.slice(-1);
      fixture.request.integrationId = "integration-2";
      const next = merged(await integrate());
      const replay = merged(
        await integrator(proxy, upstream, scratch).integrate(original, AbortSignal.timeout(30_000)),
      );
      expect(replay.git.headSha).toBe(landed);
      expect(await target()).toBe(next.git.headSha);
    } finally {
      await lossyServer?.close();
    }
  }, 30_000);

  it("refuses reuse of one integration id with different inputs", async () => {
    await cleanPartitions(fixture);
    const original = merged(await integrate());
    await fixture.branch(3, (work) => writeFile(join(work, "redone.txt"), "redone"));
    expect(await integrate()).toMatchObject({ ok: false, error: { code: "invalid_integration" } });
    expect(await target()).toBe(original.git.headSha);
  }, 30_000);

  it("does not replace an unrelated target even after publishing an integration", async () => {
    const [foreign] = await cleanPartitions(fixture);
    merged(await integrate());
    if (!foreign) throw new Error("missing partition");
    await git(bare, "update-ref", targetRef, foreign);
    await fixture.branch(3, (work) => writeFile(join(work, "redone.txt"), "redone"));
    fixture.request.branches = fixture.request.branches.slice(-1);
    fixture.request.integrationId = "integration-2";
    expect(await integrate()).toMatchObject({ ok: false, error: { code: "target_changed" } });
    expect(await target()).toBe(foreign);
  }, 30_000);

  it("rejects reserved branch ids as integration stages before opening the proxy", async () => {
    await cleanPartitions(fixture);
    fixture.request.stage = { ...stage, id: "b3" };
    fixture.request.targetRef = ref("b3");
    expect(await integrate()).toMatchObject({ ok: false, error: { code: "invalid_integration" } });
    expect(proxy.opened).toEqual([]);
  }, 30_000);
  (hasFactoryNet ? it : it.skip)(
    "integrates and recovers through the factory-net git proxy binary",
    async () => {
      await cleanPartitions(fixture);
      const forgePath = `/${fixture.request.repo}.git`;
      const upstreamSession = await proxy.open({
        runId,
        stage,
        repo: fixture.request.repo,
        upstream,
        pushRefs: [targetRef],
        credential,
        reach: "loopback",
        expiresAt: Date.now() + 600_000,
      });
      if (!upstreamSession.ok) throw new Error("could not open test forge");
      const forge = await serveIntegrationUpstream(forgePath, upstreamSession.value.remoteUrl);
      try {
        await withFactoryNetProxy(async (sidecar) => {
          const sessions: string[] = [];
          const track = {
            ...sidecar,
            async open(request: Parameters<GitProxy["open"]>[0]) {
              const result = await sidecar.open(request);
              if (result.ok) sessions.push(result.value.id);
              return result;
            },
          };
          const integrate = () =>
            integrator(track, forge.url, scratch).integrate(
              fixture.request,
              AbortSignal.timeout(30_000),
            );
          const first = await integrate();
          const change = merged(first);
          expect(await target()).toBe(change.git.headSha);
          const [pushed] = sessions;
          if (!pushed) throw new Error("expected a Git session");
          expect(await sidecar.pushes(pushed)).toMatchObject({
            ok: true,
            value: [{ ref: targetRef, newSha: change.git.headSha, accepted: true }],
          });
          expect(await integrate()).toEqual(first);
          const [, retry] = sessions;
          if (!retry) throw new Error("expected a retry session");
          expect(await sidecar.pushes(retry)).toEqual({ ok: true, value: [] });

          await fixture.branch(3, (work) => writeFile(join(work, "updated.txt"), "updated"));
          fixture.request.branches = fixture.request.branches.slice(-1);
          fixture.request.integrationId = "integration-2";
          const replacement = merged(await integrate());
          expect(await target()).toBe(replacement.git.headSha);
          const [, , second] = sessions;
          if (!second) throw new Error("expected a replacement session");
          expect(await sidecar.pushes(second)).toMatchObject({
            ok: true,
            value: [
              {
                ref: targetRef,
                oldSha: change.git.headSha,
                newSha: replacement.git.headSha,
                accepted: true,
              },
            ],
          });
        });
      } finally {
        await forge.close();
      }
    },
    600_000,
  );
});

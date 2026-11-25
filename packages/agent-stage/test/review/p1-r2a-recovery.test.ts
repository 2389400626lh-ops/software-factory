import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalProvider } from "@agentrail/sandbox/local";
import { expect, it } from "vitest";
import {
  createAgentStageExecutor,
  defaultAgentsFactoryDir,
  HEADINGS,
  loadAgent,
} from "../../src/index.ts";
import { startFakeGitProxy } from "../fake-git-proxy.ts";
import {
  baseRequest,
  CLAUDE_SIMPLE,
  FAKE_TOKEN,
  fakeHarness,
  forgeRepository,
  git,
  hooks,
  memoryBlobs,
} from "../support.ts";

// AGT-01: model the crash window after a successful push but before the outcome is committed.
it("preserves work already pushed when the identical first attempt is redelivered", async () => {
  const forge = await forgeRepository();
  const proxy = await startFakeGitProxy(forge.bare);
  const dir = await mkdtemp(join(tmpdir(), "sf-p1-r2a-agent-"));
  try {
    const agent = await loadAgent(defaultAgentsFactoryDir(), "implement");
    if (!agent.ok) throw Error(agent.error.message);
    const ref = "refs/heads/factory/r_test1/implement";
    const req = baseRequest({
      stage: "implement",
      baseSha: forge.baseSha,
      agent: agent.value,
      outputs: [{ name: "change", type: "git/change" }],
      pushRef: ref,
    });
    const blobs = memoryBlobs();
    async function attempt(script: string) {
      const fake = await fakeHarness({
        dir,
        sessionId: CLAUDE_SIMPLE,
        turns: [{ prompt: HEADINGS.workItem, stdout: "claude/simple.jsonl", run: script }],
      });
      const worker = createAgentStageExecutor({
        gitProxy: proxy,
        blobs,
        gitCredential: async () => ({
          ok: true,
          value: { token: FAKE_TOKEN, expiresAt: Date.now() + 60_000 },
        }),
        sandboxes: {
          local: {
            provider: createLocalProvider(),
            env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          },
        },
        harnesses: { "claude-code": fake.factory },
        modelProxyUrl: "http://127.0.0.1:55519",
        skills: {
          fetch: async () => {
            throw Error("unexpected skill");
          },
        },
      });
      return worker.run(req, hooks());
    }
    const original = await attempt("echo one > first.txt");
    if (original.kind === "failed") throw Error(original.error.message);
    expect(original.kind).toBe("submitted");
    // A fresh worker gets the identical request. Its new output should preserve the existing work.
    const retried = await attempt("echo two > second.txt");
    if (retried.kind === "failed") throw Error(retried.error.message);
    expect(retried.kind).toBe("submitted");
    const names = await git(forge.bare, ["ls-tree", "-r", "--name-only", ref]);
    expect(names.split("\n")).toContain("first.txt");
    expect(names.split("\n")).toContain("second.txt");
    const tip = await forge.refSha(ref);
    const unchanged = await attempt("true");
    expect(unchanged.kind).toBe("submitted");
    expect(await forge.refSha(ref)).toBe(tip);
    // Model another writer moving the ref after checkout. The stale worker cannot replace it.
    const raced = await attempt(
      `git --git-dir="${forge.bare}" update-ref ${ref} ${forge.baseSha} ${tip} && echo race > race.txt`,
    );
    expect(raced).toMatchObject({
      kind: "failed",
      retryable: true,
      error: { code: "push_failed" },
    });
    expect(await forge.refSha(ref)).toBe(forge.baseSha);
  } finally {
    await proxy.stop();
    await forge.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

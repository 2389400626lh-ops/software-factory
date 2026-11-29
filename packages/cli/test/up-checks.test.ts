// Synthetic run history for the coordinator's durable check publication queue.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FactoryEvent } from "@agentrail/contracts";
import { createGitHubClient, staticToken } from "@agentrail/github";
import { expect, it } from "vitest";
import { wireChecks } from "../src/up-checks.ts";

it("keeps the original head and capped retry deadlines through restart and later gate passes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "sf-p2-f91-checks-"));
  const queuePath = join(directory, "check-publications.json");
  let now = 0;
  const runId = "r_check";
  const events: FactoryEvent[] = [];
  const heads: string[] = [];
  const warnings: string[] = [];
  function record(type: FactoryEvent["type"], payload: unknown) {
    events.push({
      id: `workflow:${events.length + 1}`,
      type,
      payload,
      occurredAt: new Date(now).toISOString(),
    } as FactoryEvent);
  }
  function pass(n: number) {
    const hash = `hash-${n}`;
    const passId = `${runId}:implement:1:pass${n}`;
    record("artifact.recorded", {
      manifest: {
        type: "git/change",
        hash,
        git: { repo: "acme/demo", commit: `head-${n}`, baseCommit: "base", baseRef: "main" },
      },
    });
    record("gate.pass_started", { passId, artifactHash: hash });
    record("gate.pass_completed", { passId, outcome: "passed" });
  }
  record("run.created", { template: { name: "acme.demo", version: 1 } });
  pass(1);
  function open() {
    return wireChecks({
      now: () => now,
      path: queuePath,
      runEvents: async () => events,
      changes: {
        stats: async () => undefined,
        read: async ({ git }) => {
          if (heads.length === 0) {
            const jobs = JSON.parse(readFileSync(queuePath, "utf8"));
            expect(jobs).toMatchObject([{ passId: `${runId}:implement:1:pass1` }]);
          }
          heads.push(git.headSha);
          return { ok: false, error: { code: "change_unreadable", message: "Synthetic outage" } };
        },
      },
      github: createGitHubClient({
        tokenProvider: staticToken("test-token-never-used"),
        fetch: async () => {
          throw Error("Unexpected forge call");
        },
      }),
      warn: (message) => warnings.push(message),
      source: { append: async () => [] },
    });
  }

  try {
    const first = open();
    const result = await first.publish(
      runId,
      {
        pull: { number: 1, url: "https://github.example/acme/demo/pull/1" },
        workItem: {
          id: "w_check",
          title: "Test",
          domain: "software",
          source: { type: "manual" },
          requester: { kind: "user", id: "tester" },
          createdAt: new Date(0).toISOString(),
        },
      },
      new AbortController().signal,
    );
    // The publisher catches read errors, including assertion failures inside the fake.
    expect(result).toMatchObject({ ok: false, error: { code: "change_unreadable" } });
    await first.close();
    pass(2);
    const restarted = open();
    // The new process owes pass 1 even though the run now points to a different commit.
    for (let i = 0; i < 15; i++) {
      now += Math.min(3_600_000, 1000 * 2 ** i) - 1;
      await restarted.tick();
      expect(heads).toHaveLength(i + 1);
      now++;
      await restarted.tick();
      expect(heads).toHaveLength(i + 2);
    }
    expect(new Set(heads)).toEqual(new Set(["head-1"]));
    now = 86_400_000;
    await restarted.tick();
    await restarted.tick();
    expect(heads).toHaveLength(16);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`${runId}:implement:1:pass1`);
    await restarted.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

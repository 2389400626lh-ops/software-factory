import type { RunView } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { createForgeObserver } from "../src/up-reviews.ts";

describe("forge merge observation", () => {
  it("observes merge-queue removal and legacy auto-merge cancellation independently", async () => {
    const repo = "owner/name";
    const headSha = "a".repeat(40);
    const hash = "sha256:change";
    let autoMerge: object | null = { enabled_at: "2026-11-28T00:00:00Z" };
    let queueEntryId: string | undefined;
    let merged = false;
    let events: { event: string }[] = [];
    const observer = createForgeObserver({
      get: async (path) =>
        Response.json(
          path.includes("/events")
            ? events
            : { number: 7, state: "open", head: { sha: headSha }, merged, auto_merge: autoMerge },
        ),
      runs: {
        active: async () => ["run"],
        view: async () =>
          ({
            current: { kind: "effect", key: "merge", queued: { number: 7 } },
            effects: {
              merge: {
                effect: "github.merge_pull_request",
                result: { status: "queued", queueEntryId },
                artifactHash: hash,
              },
            },
            versions: [{ hash, git: { repo, commit: headSha } }],
          }) as unknown as RunView,
      },
    });
    const read = () =>
      observer.pullRequest({ repo, number: 7, headSha }, new AbortController().signal);
    expect(await read()).toMatchObject({ ok: true, value: { state: "open", queued: true } });
    autoMerge = null;
    expect(await read()).toMatchObject({ ok: true, value: { state: "open", queued: false } });
    queueEntryId = "real-queue-entry";
    expect(await read()).toEqual({ ok: true, value: { state: "open", headSha } });
    autoMerge = { enabled_at: "2026-11-28T00:00:00Z" };
    expect(await read()).toEqual({ ok: true, value: { state: "open", headSha } });
    events = [{ event: "added_to_merge_queue" }];
    expect(await read()).toMatchObject({ ok: true, value: { state: "open", queued: true } });
    events.push({ event: "removed_from_merge_queue" });
    expect(await read()).toMatchObject({ ok: true, value: { state: "open", queued: false } });
    merged = true;
    expect(await read()).toMatchObject({ ok: true, value: { state: "merged" } });
  });
});

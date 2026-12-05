import type { RunActionRequest } from "@agentrail/contracts";
import { demoData, LOCAL_OWNER, memorySource, startServer, toEvents } from "@agentrail/server";
import { serveNode } from "@agentrail/server/serve-node";
import { expect, it } from "vitest";
import { createClient } from "../src/index.ts";

it("reads, submits, acts, resumes and aborts over the local server socket", async () => {
  const NOW = Date.parse("2026-11-24T12:00:00Z");
  const seed = toEvents(demoData(NOW, LOCAL_OWNER).seed);
  const actions: RunActionRequest[] = [];
  const source = memorySource(seed, { now: () => NOW });
  const server = await startServer({
    port: 0,
    serve: process.versions.bun
      ? (await import("@agentrail/server/serve-bun")).serveBun
      : serveNode,
    me: LOCAL_OWNER,
    source,
    version: "test",
    workflows: () => [],
    coordinator: {
      submitWorkItem: async (input) => {
        const template = seed.find((e) => e.type === "work_item.created");
        if (!template) throw new Error("Missing demo work item");
        const workItem = { ...template.payload.workItem, id: "w_test", title: input.title };
        source.append([
          {
            ...template,
            id: "sdk:1",
            node: "sdk",
            seq: 1,
            stream: "work_item:w_test",
            payload: { workItem },
          },
        ]);
        return {
          ok: true,
          value: { workItemId: workItem.id, runId: "r_demo913", duplicate: false },
        };
      },
      act: async (_run, action) => {
        actions.push(action);
        if (action.kind === "retry")
          return { ok: false, error: { code: "not_applicable", message: "Cannot retry" } };
        return { ok: true, value: undefined };
      },
      estimate: async () => ({
        ok: true,
        value: {
          usd: { low: 0, expected: 1, high: 2 },
          minutes: { low: 0, expected: 1, high: 2 },
          basis: { kind: "prices", note: "fixture" },
          byStage: [],
        },
      }),
    },
  });
  const sdk = createClient({ baseUrl: server.url });
  try {
    expect(await sdk.health()).toMatchObject({ ok: true, value: { version: "test" } });
    expect(await sdk.me()).toMatchObject({ ok: true, value: { id: LOCAL_OWNER.id } });
    expect(await sdk.listRuns()).toMatchObject({ ok: true, value: expect.any(Array) });
    expect(await sdk.getRun("r_demo913")).toMatchObject({
      ok: true,
      value: { run: { id: "r_demo913" } },
    });
    expect((await sdk.getRunEvents("r_demo913")).ok).toBe(true);
    expect((await sdk.getRunPreviews("r_demo913")).ok).toBe(true);
    expect((await sdk.listWorkItems()).ok).toBe(true);
    const input = { title: "Review local changes", repo: "demo/repo" };
    expect(await sdk.createWorkItem(input)).toMatchObject({
      ok: true,
      value: { workItemId: "w_test", duplicate: false },
    });
    expect(await sdk.listWorkItems()).toMatchObject({
      ok: true,
      value: expect.arrayContaining([
        expect.objectContaining({
          workItem: expect.objectContaining({ id: "w_test", title: input.title }),
        }),
      ]),
    });
    expect(await sdk.estimateWorkItem(input)).toMatchObject({
      ok: true,
      value: { usd: { expected: 1 } },
    });
    expect(
      await sdk.actOnRun("r_demo913", {
        kind: "approve",
        approvalId: "ap_test",
        bindsTo: [{ name: "spec", hash: `sha256:${"a".repeat(64)}` }],
      }),
    ).toMatchObject({ ok: true });
    expect(actions[0]).toMatchObject({ kind: "decide", decision: "approve" });
    expect(await sdk.actOnRun("r_demo913", { kind: "retry" })).toMatchObject({
      ok: false,
      error: { status: 409, code: "not_applicable" },
    });
    expect(await sdk.getRun("r_unknown")).toMatchObject({ ok: false, error: { status: 404 } });
    expect((await sdk.listInbox()).ok).toBe(true);
    expect((await sdk.listLedger()).ok).toBe(true);
    expect(await sdk.listWorkflows()).toEqual({ ok: true, value: [] });
    const controller = new AbortController();
    const events = sdk.streamEvents({
      signal: controller.signal,
      lastEventId: seed[0]?.id as string,
    });
    try {
      expect((await events.next()).value?.id).toBe(seed[1]?.id);
      controller.abort();
      expect((await events.next()).done).toBe(true);
    } finally {
      controller.abort();
      await events.return(undefined);
    }
  } finally {
    await server.close();
  }
});

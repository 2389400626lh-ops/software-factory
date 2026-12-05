import {
  API_ROUTES,
  type EventEnvelope,
  type InboxItem,
  MOBILE_WORKSPACE_HEADER,
  type RunSummary,
} from "@agentrail/contracts";
import { FactoryClient } from "@agentrail/sdk";
import { describe, expect, it } from "vitest";
import { createMobileInboxController, groupInbox } from "../src/inbox/controller.ts";

function row(id: string, kind: InboxItem["kind"], runId = id): InboxItem {
  return { id, kind, run: { id: runId, status: "running" } } as InboxItem;
}
function run(id: RunSummary["id"], status: RunSummary["status"]): RunSummary {
  return { id, status } as RunSummary;
}

function fixture() {
  const streams: {
    signal: AbortSignal;
    headers: Headers;
    url: string;
    send(event: EventEnvelope): void;
  }[] = [];
  const inboxReads: string[] = [];
  let rejectedCursor = false;
  const workspaceClient = (workspaceId: string) =>
    new FactoryClient({
      baseUrl: "https://factory.example",
      workspaceId,
      bearer: "test-token-access",
      fetch: async (url, init) => {
        const path = new URL(url).pathname;
        if (path === API_ROUTES.events) {
          if (rejectedCursor && new Headers(init.headers).has("last-event-id")) {
            rejectedCursor = false;
            return Response.json({ error: "Unknown event cursor" }, { status: 410 });
          }
          const { signal } = init;
          if (!signal) throw new Error("Expected a stream abort signal");
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              streams.push({
                signal,
                headers: new Headers(init.headers),
                url,
                send(event) {
                  controller.enqueue(
                    new TextEncoder().encode(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`),
                  );
                },
              });
            },
          });
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        }
        if (path === API_ROUTES.inbox) {
          inboxReads.push(workspaceId);
          return Response.json([row(workspaceId, "approval")]);
        }
        return Response.json([]);
      },
    });
  const controller = createMobileInboxController({ debounceMs: 5 });
  return {
    streams,
    inboxReads,
    workspaceClient,
    controller,
    rejectNextCursor: () => {
      rejectedCursor = true;
    },
  };
}

const event = (seq: number, type = "approval.requested"): EventEnvelope => ({
  id: `test-node:${seq}`,
  node: "test-node",
  seq,
  hlc: "1760000000000:00000:test-node",
  type,
  typeVersion: 1,
  stream: "run:r_one",
  actor: { kind: "system", component: "test" },
  occurredAt: "2026-12-04T12:30:00Z",
  payload: {},
});

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(condition()).toBe(true);
}

describe("mobile decision inbox", () => {
  it("groups all attention rows and excludes them and terminal runs from Active runs", () => {
    const inbox = [
      row("a", "approval"),
      row("s", "stale_approval"),
      row("o", "override_request"),
      row("q", "question"),
      row("i", "inconclusive"),
      row("b", "blocked"),
      row("r", "returned"),
    ];
    const groups = groupInbox(inbox, [
      run("a", "awaiting_approval"),
      run("b", "blocked"),
      run("r", "running"),
      run("live", "running"),
      run("queued", "queued"),
      run("done", "succeeded"),
    ]);
    expect(groups.needsReview.map(({ id }) => id)).toEqual(["a", "s", "o", "q", "i"]);
    expect(groups.blocked.map(({ id }) => id)).toEqual(["b", "r"]);
    expect(groups.running.map(({ id }) => id)).toEqual(["live", "queued"]);
  });

  it("debounces events and resumes with Last-Event-ID after backgrounding", async () => {
    const { controller, workspaceClient, inboxReads, streams } = fixture();
    try {
      await controller.setWorkspace("one", workspaceClient("one"));
      controller.startStream();
      await until(() => streams.length === 1);
      expect(streams[0]?.headers.get("authorization")).toBe("Bearer test-token-access");
      expect(streams[0]?.url).toBe(`https://factory.example${API_ROUTES.events}`);
      streams[0]?.send(event(1));
      streams[0]?.send(event(2, "run.status_changed"));
      await until(() => inboxReads.length === 2);
      controller.pauseStream();
      expect(streams[0]?.signal.aborted).toBe(true);
      expect(controller.getSnapshot().connection).toBe("paused");
      await controller.resumeStream();
      await until(() => streams.length === 2);
      expect(streams[1]?.headers.get("last-event-id")).toBe("test-node:2");
      expect(inboxReads).toEqual(["one", "one", "one"]);
    } finally {
      controller.pauseStream();
    }
  });

  it("aborts the old stream and resets the cursor at a workspace switch", async () => {
    const { controller, workspaceClient, streams } = fixture();
    try {
      await controller.setWorkspace("one", workspaceClient("one"));
      controller.startStream();
      await until(() => streams.length === 1);
      streams[0]?.send(event(1));
      await until(() => controller.getSnapshot().lastEventId === "test-node:1");
      await controller.setWorkspace("two", workspaceClient("two"));
      await until(() => streams.length === 2);
      expect(streams[0]?.signal.aborted).toBe(true);
      expect(streams[1]?.headers.get("last-event-id")).toBeNull();
      expect(streams[1]?.headers.get(MOBILE_WORKSPACE_HEADER)).toBe("two");
      expect(controller.getSnapshot().needsReview.map(({ id }) => id)).toEqual(["two"]);
    } finally {
      controller.pauseStream();
    }
  });

  it("opens a fresh stream if the server no longer knows the resume cursor", async () => {
    const { controller, workspaceClient, streams, rejectNextCursor } = fixture();
    try {
      await controller.setWorkspace("one", workspaceClient("one"));
      controller.startStream();
      await until(() => streams.length === 1);
      streams[0]?.send(event(1));
      await until(() => controller.getSnapshot().lastEventId === "test-node:1");
      controller.pauseStream();
      rejectNextCursor();
      await controller.resumeStream();
      await until(() => streams.length === 2);
      expect(streams[1]?.headers.get("last-event-id")).toBeNull();
      expect(controller.getSnapshot().lastEventId).toBeUndefined();
    } finally {
      controller.pauseStream();
    }
  });
});

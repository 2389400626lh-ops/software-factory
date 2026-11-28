import type { Fence } from "@agentrail/core";
import { expect, it } from "vitest";
import { type PeerIdentity, WORKER_ROUTES } from "../src/contract.ts";
import { workerClient } from "../src/worker-client.ts";
import { type WorkerRoutesService, workerRoutes } from "../src/worker-routes.ts";

const fence: Fence = { stream: "run/r_test", holder: "verified-box", epoch: 1, generation: 1 };
const peer: PeerIdentity = {
  node: fence.holder,
  key: "fixture",
  roles: ["worker"],
  transport: "unix",
};

it("carries the five fenced calls through the worker client to the coordinator", async () => {
  const called: unknown[][] = [];
  const unexpected = async () => {
    throw new Error("Unexpected worker call");
  };
  const routes = workerRoutes({
    hello: unexpected,
    claim: unexpected,
    renew: unexpected,
    pushes: unexpected,
    report: unexpected,
    release: unexpected,
    blobs: { read: unexpected, write: unexpected },
    admit() {},
    async previewOpened(...args) {
      called.push(args);
      return { ok: true, value: { previewId: "pv:attempt:3000" } };
    },
    async previewClosed(...args) {
      called.push(args);
      return { ok: true, value: { previewId: "pv:attempt:3000" } };
    },
    async previewViewer(...args) {
      called.push(args);
      return { ok: true, value: { allowed: false, reason: "directory denied read" } };
    },
    async sessionEvents(...args) {
      called.push(args);
      return { ok: true, value: { accepted: 1 } };
    },
    async guidanceDelivered(...args) {
      called.push(args);
      return { ok: true, value: { recorded: 1 } };
    },
  } satisfies WorkerRoutesService);
  const client = workerClient({
    coordinator: { transport: "unix", socketPath: "/fixture" },
    transport: {
      async request(_peer, req) {
        const response = await routes.handle(peer, {
          method: req.method,
          path: req.path,
          headers: req.headers ?? {},
          body: req.body ?? new Uint8Array(),
          signal: new AbortController().signal,
        });
        return { ok: true, value: response };
      },
    },
  });
  const id = "pv:attempt:3000";
  const opened = { port: 3000, url: "https://preview.test:7410" };
  const closed = { previewId: id };
  const viewer = {
    previewId: id,
    identity: { kind: "tailnet", id: "123", login: "user@preview.test" },
  } as const;
  const events = [{ type: "turn.started", seq: 1, turn: 1 }] as const;
  const delivered = [{ id: "guidance", outcome: "next_turn" }] as const;
  const inputs = { worker: "untrusted-body-name", fence };
  expect(await client.previewOpened?.(inputs.worker, fence, opened)).toMatchObject({ ok: true });
  expect(await client.previewClosed?.(inputs.worker, fence, closed)).toMatchObject({ ok: true });
  expect(await client.previewViewer?.(inputs.worker, fence, viewer)).toMatchObject({
    ok: true,
    value: { allowed: false },
  });
  expect(await client.sessionEvents?.(inputs.worker, fence, [...events])).toMatchObject({
    ok: true,
    value: { accepted: 1 },
  });
  expect(await client.guidanceDelivered?.(inputs.worker, fence, [...delivered])).toMatchObject({
    ok: true,
    value: { recorded: 1 },
  });
  expect(called).toEqual(
    [opened, closed, viewer, events, delivered].map((arg) => [peer.node, fence, arg]),
  );

  const invalidCalls = [
    [WORKER_ROUTES.previewOpened, { preview: { ...opened, url: "x".repeat(2049) } }],
    [WORKER_ROUTES.previewClosed, { closed: { ...closed, detail: "x".repeat(4097) } }],
    [WORKER_ROUTES.previewClosed, { closed: { previewId: "x".repeat(257) } }],
    [WORKER_ROUTES.previewViewer, { request: { ...viewer, previewId: "x".repeat(257) } }],
    [
      WORKER_ROUTES.previewViewer,
      {
        request: { ...viewer, identity: { ...viewer.identity, login: "x".repeat(321) } },
      },
    ],
    [
      WORKER_ROUTES.sessionEvents,
      {
        events: [{ ...events[0], type: "raw", payload: { text: "é".repeat(512 * 1024) } }],
      },
    ],
    [WORKER_ROUTES.guidanceDelivered, { delivered: [{ ...delivered[0], id: "x".repeat(257) }] }],
  ] as const;
  const statuses = [];
  for (const [path, body] of invalidCalls) {
    const response = await routes.handle(peer, {
      method: "POST",
      path,
      headers: {},
      body: new TextEncoder().encode(JSON.stringify({ fence, ...body })),
      signal: new AbortController().signal,
    });
    statuses.push(response.status);
  }
  expect(statuses).toEqual(invalidCalls.map(() => 400));

  const batch = await routes.handle(peer, {
    method: "POST",
    path: WORKER_ROUTES.sessionEvents,
    headers: {},
    body: new TextEncoder().encode(
      JSON.stringify({ fence, events: Array.from({ length: 65 }, () => events[0]) }),
    ),
    signal: new AbortController().signal,
  });
  expect(batch.status).toBe(400);
  expect(called).toHaveLength(5);
});

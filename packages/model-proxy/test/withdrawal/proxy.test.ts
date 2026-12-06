import { expect, it, vi } from "vitest";
import { RunRegistry } from "../../src/registry.ts";
import { createWithdrawalProxy, type ModelBinding } from "../../src/withdrawal/index.ts";

const grant: ModelBinding = {
  runId: "run",
  providerId: "openai",
  modelId: "v1",
  modelGlobalSwitchGen: 0,
  modelScopeSwitchGen: 0,
};
function setup() {
  let live: ModelBinding | undefined = grant,
    now = 0;
  const registry = new RunRegistry();
  const revokeGrants = vi.fn(),
    terminateWorker = vi.fn();
  const gate = createWithdrawalProxy({
    heartbeatMs: 5000,
    now: () => now,
    async withBinding(selection, accept) {
      if (
        live &&
        selection.runId === live.runId &&
        selection.modelId === live.modelId &&
        selection.providerId === live.providerId
      )
        accept(live);
    },
    revokeTokens: (id) => {
      registry.revoke(id);
    },
    revokeGrants,
    terminateWorker,
  });
  gate.heartbeat();
  return {
    gate,
    registry,
    revokeGrants,
    terminateWorker,
    change: (g?: ModelBinding) => {
      live = g;
    },
    advance: () => {
      now += 5000;
    },
  };
}
it("aborts a blocked upstream, revokes grants, and rejects a new retry or mint", async () => {
  const f = setup();
  const token = await f.gate.mint(grant, async () =>
    f.registry.issue({
      runId: "run",
      providers: ["openai"],
      models: ["v1"],
      expiresAt: Date.now() + 60000,
      budget: {},
    }),
  );
  const stream = f.gate.open(grant, grant);
  const { promise: opened, resolve: start } = Promise.withResolvers<void>();
  const blocked = stream.use(
    (signal) =>
      new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => reject(Error("upstream cancelled")), { once: true });
        start();
      }),
  );
  await opened;
  f.change();
  const revoking = f.gate.revoke("run");
  expect(stream.signal.aborted).toBe(true);
  await expect(blocked).rejects.toThrow();
  await revoking;
  expect((await f.registry.lookup(token)).ok).toBe(false);
  expect(f.revokeGrants).toHaveBeenCalledWith("run");
  expect(f.terminateWorker).toHaveBeenCalledWith("run");
  const send = vi.fn();
  await expect(f.gate.open(grant, grant).use(send)).rejects.toThrow();
  await expect(f.gate.mint(grant, send)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  f.gate.disconnect();
});
it("rechecks every chunk and denies stale tokens after a generation advance", async () => {
  const f = setup(),
    stream = f.gate.open(grant, grant),
    send = vi.fn();
  await stream.use(send);
  f.change({ ...grant, modelScopeSwitchGen: 2 });
  await expect(stream.use(send)).rejects.toThrow();
  await expect(f.gate.open(grant, grant).use(send)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  f.gate.disconnect();
});
it("fails closed on disconnect and heartbeat expiry, including idle streams", async () => {
  const f = setup(),
    s = f.gate.open(grant, grant);
  await s.use(() => true);
  f.gate.disconnect();
  expect(s.signal.aborted).toBe(true);
  await expect(f.gate.mint(grant, vi.fn())).rejects.toThrow("unavailable");
  f.gate.heartbeat();
  const s2 = f.gate.open(grant, grant);
  f.advance();
  await expect(s2.use(vi.fn())).rejects.toThrow("unavailable");
  expect(s2.signal.aborted).toBe(true);
  f.gate.disconnect();
});

it("closes a real response body while the next upstream chunk is pending", async () => {
  const f = setup();
  const stream = f.gate.open(grant, grant);
  let source: ReadableStreamDefaultController<string> | undefined;
  const cancel = vi.fn();
  const upstream = new ReadableStream<string>({
    start(c) {
      source = c;
    },
    cancel,
  });
  const { guardedBody } = await import("../../src/withdrawal/index.ts");
  const reader = guardedBody(upstream, stream).getReader();
  source?.enqueue("before");
  expect(await reader.read()).toEqual({ value: "before", done: false });
  const read = reader.read();
  f.change();
  const revoked = f.gate.revoke("run");
  await expect(read).rejects.toThrow();
  await revoked;
  expect(cancel).toHaveBeenCalledTimes(1);
  f.gate.disconnect();
});

it("expires a silent authority with a mint awaiting validation and an idle stream", async () => {
  const { promise: waiting, resolve } = Promise.withResolvers<void>();
  const { promise: hold, resolve: resume } = Promise.withResolvers<void>();
  const gate = createWithdrawalProxy({
    heartbeatMs: 40,
    async withBinding(_, accept) {
      resolve();
      await hold;
      accept(grant);
    },
    revokeGrants: vi.fn(),
    revokeTokens: vi.fn(),
    terminateWorker: vi.fn(),
  });
  gate.heartbeat();
  const idle = gate.open(grant, grant),
    issue = vi.fn();
  const mint = gate.mint(grant, issue);
  await waiting;
  // Keep the loop alive while the proxy's unreferenced heartbeat timer expires.
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await expect(mint).rejects.toThrow("unavailable");
    expect(idle.signal.aborted).toBe(true);
    resume();
    await Promise.resolve();
    expect(issue).not.toHaveBeenCalled();
  } finally {
    clearTimeout(keepAlive);
    gate.disconnect();
    resume();
  }
});

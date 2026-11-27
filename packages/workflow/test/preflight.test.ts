/**
 * The connection preflight (P2-24): an attempt whose profile grants MCP servers starts only once
 * a check finds every connection; a missing one blocks the run `needs_connection` and the run
 * resumes when a later check is empty; a check that couldn't run is retried and neither starts
 * the attempt nor blocks the run. The real engine, scheduler and coordinator run over a memory
 * store with a fake clock; the `ConnectionPreflight` is a fake.
 */
import { validate } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type ConnectionPreflight,
  connectionName,
  type FactoryDocument,
  type MissingConnection,
  needsOf,
  type PreflightOptions,
  parsePreflightTimer,
  preflightTimerId,
  type RequiredConnection,
  type Result,
} from "../src/index.ts";
import { agent, owner, requester, type SetupOptions, setup } from "./fixture.ts";

const SENTRY = "https://mcp.sentry.example/mcp";
const WIKI = "https://wiki.example/mcp";
const BOT = "bot:acme";

/** Every agent stage of the run picks this profile, so every attempt needs Sentry. */
const profile = (servers: string[] = ["sentry"]): FactoryDocument => ({
  file: ".factory/profiles/observability.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "TaskProfile",
    metadata: { name: "observability" },
    spec: {
      match: "true",
      ...(servers.length > 0
        ? { mcp: servers.map((server) => ({ server, tools: ["search"] })) }
        : {}),
      context: { budget_tokens: 4000 },
    },
  },
});

type Check = Parameters<ConnectionPreflight["check"]>[0];

/** The broker's preflight, as the engine sees it: grants by resource, and ways to fail. */
function fakePreflight() {
  const grants = new Map<string, string[]>();
  const known = new Set([SENTRY, WIKI]);
  const calls: Check[] = [];
  let failures: (Result<MissingConnection[]> | "throw" | "hang")[] = [];
  const hooks: { afterCheck?: (input: Check) => void; hold?: Promise<void> } = {};
  const check: ConnectionPreflight = {
    async check(input, signal) {
      calls.push(structuredClone(input));
      const failure = failures.shift();
      if (failure === "throw") throw new Error("ECONNREFUSED broker.sock");
      if (failure === "hang")
        return new Promise((resolve) => {
          signal.addEventListener("abort", () =>
            resolve({ ok: false, error: { code: "aborted", message: "aborted" } }),
          );
        });
      if (failure) return failure;
      const missing: MissingConnection[] = [];
      for (const need of input.needs) {
        const granted = grants.get(need.resource);
        if (!known.has(need.resource))
          missing.push({
            resource: need.resource,
            subject: input.actor,
            reason: "unknown_resource",
          });
        else if (!granted)
          missing.push({
            resource: need.resource,
            subject: input.actor,
            reason: "needs_connection",
          });
        else {
          const lacking = need.scopes.filter((s) => !granted.includes(s));
          if (lacking.length > 0)
            missing.push({
              resource: need.resource,
              subject: input.actor,
              reason: "insufficient_scope",
              missingScopes: lacking,
            });
        }
      }
      hooks.afterCheck?.(input);
      // A slow check: it looked at the grants above, and answers only when released.
      const hold = hooks.hold;
      delete hooks.hold;
      await hold;
      return { ok: true, value: missing };
    },
  };
  return {
    check,
    calls,
    hooks,
    connect: (resource: string, scopes: string[] = []) => grants.set(resource, scopes),
    disconnect: (resource: string) => grants.delete(resource),
    /** The next checks fail this way, in order, before the grants are looked at again. */
    failNext(...next: typeof failures) {
      failures = [...failures, ...next];
    },
    unreachable: (): Result<MissingConnection[]> => ({
      ok: false,
      error: { code: "broker_unreachable", message: "the broker didn't answer" },
    }),
  };
}

const SERVERS: Record<string, { resource: string; scopes?: string[] }> = {
  sentry: { resource: SENTRY, scopes: ["event:read"] },
  wiki: { resource: WIKI },
};

async function world(
  options: SetupOptions & { servers?: string[]; preflight?: Partial<PreflightOptions> } = {},
) {
  const broker = fakePreflight();
  const { servers, preflight, ...rest } = options;
  const t = await setup({
    ...rest,
    docs: [profile(servers), ...(rest.docs ?? [])],
    engine: {
      preflight: { check: broker.check, server: (name) => SERVERS[name], actor: BOT, ...preflight },
    },
  });
  const advance = async (ms: number) => {
    t.clock.now += ms;
    await t.drain();
  };
  const statuses = async (runId: string) =>
    (await t.events(runId))
      .filter((e) => e.type === "run.status_changed")
      .map((e) => {
        const p = e.payload as { to: string; reason?: string };
        return `${p.to}:${p.reason ?? ""}`;
      });
  const leases = async (runId: string) =>
    (await t.events(runId)).filter((e) => e.type === "lease.granted").length;
  return { t, broker, advance, statuses, leases };
}

describe("the connection preflight at attempt start", () => {
  it("offers the attempt only after a check finds every connection, and checks each attempt", async () => {
    const { t, broker, statuses } = await world();
    broker.connect(SENTRY, ["event:read"]);
    const runId = await t.submit();
    // Before the scheduler runs anything the attempt waits for its check: no worker can take it.
    let v = await t.view(runId);
    expect(v.status).toBe("queued");
    expect(v.reason).toBe("checking_connections");
    expect(v.current).toEqual({ kind: "preflight", stage: { id: "triage", attempt: 1 } });
    await t.drain();
    v = await t.view(runId);
    expect(v.status).toBe("awaiting_approval");
    expect(broker.calls[0]).toEqual({
      runId,
      stage: { id: "triage", attempt: 1 },
      actor: BOT,
      needs: [{ resource: SENTRY, scopes: ["event:read"] }],
    });
    // Every agent attempt was checked before it started: triage, then implement.
    expect(broker.calls.map((c) => c.stage.id)).toEqual(
      (await t.events(runId))
        .filter((e) => e.type === "lease.granted")
        .map((e) => (e.payload as { stage: { id: string } }).stage.id),
    );
    expect((await statuses(runId)).slice(0, 3)).toEqual([
      "queued:checking_connections",
      "queued:waiting_for_agent_slot",
      "running:stage_started",
    ]);
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("checks nothing for a profile that grants no MCP server: today's events exactly", async () => {
    const plain = await setup();
    const plainRun = await plain.submit();
    await plain.drain();
    const { t, broker } = await world({ servers: [] });
    const runId = await t.submit();
    await t.drain();
    expect(broker.calls).toHaveLength(0);
    const shape = async (h: typeof t, id: string) =>
      (await h.events(id)).map((e) => {
        const p = e.payload as { to?: string; reason?: string };
        return e.type === "run.status_changed" ? `${e.type}:${p.to}:${p.reason ?? ""}` : e.type;
      });
    expect(await shape(t, runId)).toEqual(await shape(plain, plainRun));
  });

  it("blocks the run needs_connection with the server named, and starts nothing", async () => {
    const { t, broker, leases } = await world();
    const runId = await t.submit();
    await t.drain();
    const v = await t.view(runId);
    expect(v.status).toBe("blocked");
    expect(v.current).toMatchObject({
      kind: "blocked",
      reason: "needs_connection",
      stage: { id: "triage", attempt: 1 },
      connection: "sentry",
    });
    const blocked = (await t.events(runId)).filter((e) => e.type === "run.status_changed").at(-1);
    expect(blocked?.payload).toMatchObject({
      to: "blocked",
      reason: "needs_connection",
      stage: { id: "triage", attempt: 1 },
      blocked: { connection: "sentry" },
      // The connection's admin: the factory's owner.
      waiting: { owner },
      detail: `triage needs a connection to sentry for ${BOT}. Connect it, and the run continues.`,
    });
    expect(validate("Event", blocked).ok).toBe(true);
    expect(await leases(runId)).toBe(0);
    expect(t.executor.requests).toHaveLength(0);
    expect(broker.calls).toHaveLength(1);
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("checks again every minute while blocked, blocks once, and resumes when connected", async () => {
    const { t, broker, advance, statuses } = await world();
    const runId = await t.submit();
    await t.drain();
    await advance(59_999);
    expect(broker.calls).toHaveLength(1);
    await advance(1);
    expect(broker.calls).toHaveLength(2);
    await advance(60_000);
    expect(broker.calls).toHaveLength(3);
    // Still missing: one block, with the deadline it was given the first time.
    expect((await statuses(runId)).filter((s) => s === "blocked:needs_connection")).toHaveLength(1);
    broker.connect(SENTRY, ["event:read"]);
    await advance(60_000);
    const v = await t.view(runId);
    expect(v.status).toBe("awaiting_approval");
    const resumed = (await t.events(runId)).find(
      (e) =>
        e.type === "run.status_changed" &&
        (e.payload as { from: string }).from === "blocked" &&
        (e.payload as { to: string }).to === "queued",
    );
    expect(resumed?.payload).toMatchObject({
      reason: "waiting_for_agent_slot",
      detail: "sentry is connected. Waiting for a free agent slot.",
    });
    // The block's own deadline went with the block: nothing is left to expire the run.
    expect(Object.values(v.timers).filter((x) => x.open && /:t\d+$/.test(x.timerId))).toEqual(
      Object.values(v.timers).filter((x) => x.open && x.timerId === v.waitTimer),
    );
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("resumes at once on a connection observation, without waiting for the minute", async () => {
    const { t, broker, statuses } = await world();
    const runId = await t.submit();
    await t.drain();
    expect((await t.view(runId)).status).toBe("blocked");
    // Nothing changed: the observation makes the run look again, and it stays blocked.
    expect(await t.engine.connectionsChanged()).toBe(1);
    await t.drain();
    expect(broker.calls).toHaveLength(2);
    expect((await t.view(runId)).status).toBe("blocked");
    broker.connect(SENTRY, ["event:read"]);
    expect(await t.engine.connectionsChanged()).toBe(1);
    await t.drain();
    expect((await t.view(runId)).status).toBe("awaiting_approval");
    expect((await statuses(runId)).filter((s) => s === "blocked:needs_connection")).toHaveLength(1);
    // A run that isn't waiting on a connection is left alone.
    expect(await t.engine.connectionsChanged()).toBe(0);
  });

  it("replaces a check in flight when a connection changes, so the change isn't missed", async () => {
    const { t, broker } = await world();
    let release = () => {};
    broker.hooks.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runId = await t.submit();
    // The first check looks (nothing is connected) and is slow to answer.
    const round = t.scheduler.tick();
    for (let i = 0; i < 100 && broker.calls.length === 0; i++)
      await new Promise((r) => setTimeout(r, 1));
    expect(broker.calls).toHaveLength(1);
    broker.connect(SENTRY, ["event:read"]);
    expect(await t.engine.connectionsChanged()).toBe(1);
    // A second observation changes nothing: the new check is already due.
    expect(await t.engine.connectionsChanged()).toBe(0);
    release();
    await round;
    await t.drain();
    // The slow check's "missing" was the older answer: the run was never blocked.
    const v = await t.view(runId);
    expect(v.status).toBe("awaiting_approval");
    expect(
      (await t.events(runId)).some(
        (e) => e.type === "run.status_changed" && (e.payload as { to: string }).to === "blocked",
      ),
    ).toBe(false);
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("checks again when a person retries the blocked run, the same attempt", async () => {
    const { t, broker } = await world();
    const runId = await t.submit();
    await t.drain();
    expect((await t.act(runId, { kind: "retry" }, owner)).ok).toBe(true);
    await t.drain();
    let v = await t.view(runId);
    expect(v.status).toBe("blocked");
    expect(v.current).toMatchObject({ stage: { id: "triage", attempt: 1 }, connection: "sentry" });
    broker.connect(SENTRY, ["event:read"]);
    expect((await t.act(runId, { kind: "retry" }, requester)).ok).toBe(true);
    await t.drain();
    v = await t.view(runId);
    expect(v.status).toBe("awaiting_approval");
    expect(v.attempts.triage).toBe(1);
    // One timer asks for one check: the retry replaced the recheck that was pending.
    const fired = (await t.events(runId)).filter(
      (e) =>
        e.type === "timer.fired" &&
        parsePreflightTimer((e.payload as { timerId: string }).timerId)?.stage.id === "triage",
    );
    expect(fired).toHaveLength(broker.calls.filter((c) => c.stage.id === "triage").length);
  });

  it("names a missing scope, a server the broker doesn't know, and how many more are missing", async () => {
    const scope = await world();
    scope.broker.connect(SENTRY, []);
    let runId = await scope.t.submit();
    await scope.t.drain();
    let last = (await scope.t.events(runId)).filter((e) => e.type === "run.status_changed").at(-1);
    expect(last?.payload).toMatchObject({
      reason: "needs_connection",
      blocked: { connection: "sentry" },
      detail: `triage needs sentry connected for ${BOT} with event:read. Reconnect it with that scope, and the run continues.`,
    });

    // A grant for a server the deployment has no entry for is asked about by its own name.
    const unknown = await world({ servers: ["pagerduty", "wiki"] });
    runId = await unknown.t.submit();
    await unknown.t.drain();
    expect(unknown.broker.calls[0]?.needs).toEqual([
      { resource: "pagerduty", scopes: [] },
      { resource: WIKI, scopes: [] },
    ]);
    last = (await unknown.t.events(runId)).filter((e) => e.type === "run.status_changed").at(-1);
    expect(last?.payload).toMatchObject({
      blocked: { connection: "pagerduty" },
      detail:
        "triage needs the MCP server pagerduty, which the broker doesn't have configured (and 1 more connection). The run continues once it is configured and connected.",
    });
    expect((await unknown.t.checkLog()).matches).toBe(true);
  });

  it("moves the block to the next missing server when the first is connected", async () => {
    const { t, broker, advance, statuses } = await world({ servers: ["sentry", "wiki"] });
    const runId = await t.submit();
    await t.drain();
    expect((await t.view(runId)).current).toMatchObject({ connection: "sentry" });
    broker.connect(SENTRY, ["event:read"]);
    await advance(60_000);
    expect((await t.view(runId)).current).toMatchObject({
      kind: "blocked",
      reason: "needs_connection",
      connection: "wiki",
    });
    expect((await statuses(runId)).filter((s) => s === "blocked:needs_connection")).toHaveLength(2);
    broker.connect(WIKI);
    await advance(60_000);
    expect((await t.view(runId)).status).toBe("awaiting_approval");
  });

  it("blocks a later attempt whose connection went away, and the first attempt's work stands", async () => {
    const { t, broker } = await world({ gates: ["failed", "satisfied"] });
    broker.connect(SENTRY, ["event:read"]);
    // The connection is removed once implement's first attempt has passed its check.
    broker.hooks.afterCheck = (input) => {
      if (input.stage.id === "implement" && input.stage.attempt === 1) broker.disconnect(SENTRY);
    };
    const runId = await t.submit();
    await t.drain();
    // The first attempt ran and failed its gates; the second can't start.
    let v = await t.view(runId);
    expect(v.current).toMatchObject({
      kind: "blocked",
      reason: "needs_connection",
      stage: { id: "implement", attempt: 2 },
      connection: "sentry",
    });
    expect(v.attempts.implement).toBe(1);
    expect(Object.keys(v.artifacts)).toContain("change");
    broker.connect(SENTRY, ["event:read"]);
    expect(await t.engine.connectionsChanged()).toBe(1);
    await t.drain();
    v = await t.view(runId);
    expect(v.attempts.implement).toBe(2);
    expect(v.status).not.toBe("blocked");
    expect((await t.checkLog()).matches).toBe(true);
  });
});

describe("a check that couldn't run", () => {
  it("is retried with a doubling wait, and neither starts the attempt nor blocks the run", async () => {
    const { t, broker, advance, statuses, leases } = await world();
    broker.connect(SENTRY, ["event:read"]);
    broker.failNext(broker.unreachable(), broker.unreachable(), "throw", broker.unreachable());
    const runId = await t.submit();
    await t.drain();
    let v = await t.view(runId);
    expect(v.status).toBe("queued");
    expect(v.current).toEqual({ kind: "preflight", stage: { id: "triage", attempt: 1 } });
    const said = (await t.events(runId)).filter((e) => e.type === "run.status_changed").at(-1);
    expect(said?.payload).toMatchObject({
      to: "queued",
      reason: "checking_connections",
      detail:
        "The connection check for triage couldn't run (the broker didn't answer); it is tried again until it can.",
    });
    // 5 s, then 10 s, then 20 s, then 40 s.
    for (const [ms, calls] of [
      [4_999, 1],
      [1, 2],
      [9_999, 2],
      [1, 3],
      [19_999, 3],
      [1, 4],
      [39_999, 4],
    ] as const) {
      await advance(ms);
      expect(broker.calls).toHaveLength(calls);
      expect((await t.view(runId)).status).toBe("queued");
      expect(await leases(runId)).toBe(0);
    }
    // Said once: the later failures only set the next timer.
    expect((await statuses(runId)).filter((s) => s === "queued:checking_connections")).toHaveLength(
      2,
    );
    expect((await statuses(runId)).some((s) => s.startsWith("blocked"))).toBe(false);
    await advance(1);
    v = await t.view(runId);
    expect(v.status).toBe("awaiting_approval");
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("never waits longer than the cap between tries", async () => {
    const { t, broker, advance } = await world({ preflight: { retryMs: 1000, maxRetryMs: 3000 } });
    broker.connect(SENTRY, ["event:read"]);
    broker.failNext(...Array.from({ length: 6 }, () => broker.unreachable()));
    const runId = await t.submit();
    await t.drain();
    for (const ms of [1000, 2000, 3000, 3000, 3000]) {
      const before = broker.calls.length;
      await advance(ms - 1);
      expect(broker.calls).toHaveLength(before);
      await advance(1);
      expect(broker.calls).toHaveLength(before + 1);
    }
    await advance(3000);
    expect((await t.view(runId)).status).toBe("awaiting_approval");
  });

  it("counts a check that never answers as one that couldn't run", async () => {
    const { t, broker, advance } = await world({ preflight: { timeoutMs: 20 } });
    broker.connect(SENTRY, ["event:read"]);
    broker.failNext("hang");
    const runId = await t.submit();
    await t.drain();
    const v = await t.view(runId);
    expect(v.status).toBe("queued");
    expect(v.current.kind).toBe("preflight");
    await advance(5_000);
    expect((await t.view(runId)).status).toBe("awaiting_approval");
  });

  it("leaves a blocked run blocked when its recheck can't run, and keeps checking", async () => {
    const { t, broker, advance, statuses } = await world();
    const runId = await t.submit();
    await t.drain();
    broker.failNext(broker.unreachable(), "throw");
    await advance(60_000);
    await advance(60_000);
    expect((await t.view(runId)).status).toBe("blocked");
    expect(broker.calls).toHaveLength(3);
    expect(await statuses(runId)).toEqual([
      "queued:checking_connections",
      "blocked:needs_connection",
    ]);
    broker.connect(SENTRY, ["event:read"]);
    await advance(60_000);
    expect((await t.view(runId)).status).toBe("awaiting_approval");
  });

  it("treats an answer the log can't read as a check that couldn't run", async () => {
    const { t, broker, advance } = await world();
    broker.connect(SENTRY, ["event:read"]);
    broker.failNext({ ok: true, value: "connected" as unknown as MissingConnection[] });
    const runId = await t.submit();
    await t.drain();
    expect((await t.view(runId)).status).toBe("queued");
    await advance(5_000);
    expect((await t.view(runId)).status).toBe("awaiting_approval");
  });
});

describe("a check and the rest of the run", () => {
  it("drops the result of a check the run has moved past (a cancel)", async () => {
    const { t, broker } = await world();
    const runId = await t.submit();
    await t.drain();
    expect((await t.act(runId, { kind: "cancel" }, requester)).ok).toBe(true);
    const v = await t.view(runId);
    expect(v.status).toBe("canceled");
    // The pending recheck went with the run.
    expect(Object.values(v.timers).filter((x) => x.open && parsePreflightTimer(x.timerId))).toEqual(
      [],
    );
    broker.connect(SENTRY, ["event:read"]);
    // A late result for the old timer changes nothing.
    const before = (await t.events(runId)).length;
    await t.engine.handle({
      key: "late-result",
      stream: `run:${runId}`,
      actor: { kind: "system", component: "connections" },
      body: {
        type: "preflight_result",
        timerId: v.preflight?.timer ?? "",
        result: { ok: true, missing: [] },
      },
    });
    expect((await t.events(runId)).length).toBe(before);
    expect(await t.engine.connectionsChanged()).toBe(0);
  });

  it("only the latest check's result counts", async () => {
    const { t, broker } = await world();
    const runId = await t.submit();
    await t.drain();
    const first = preflightTimerId(runId, { id: "triage", attempt: 1 }, 1);
    expect((await t.view(runId)).preflight?.timer).toBe(
      preflightTimerId(runId, { id: "triage", attempt: 1 }, 2),
    );
    // The first check's result, delivered again (a duplicate), would have unblocked the run.
    const before = (await t.events(runId)).length;
    await t.engine.handle({
      key: "stale-result",
      stream: `run:${runId}`,
      actor: { kind: "system", component: "connections" },
      body: { type: "preflight_result", timerId: first, result: { ok: true, missing: [] } },
    });
    expect((await t.events(runId)).length).toBe(before);
    expect((await t.view(runId)).status).toBe("blocked");
    expect(broker.calls).toHaveLength(1);
  });

  it("finishes a check after a restart: a new engine on the same store", async () => {
    const first = await world();
    const runId = await first.t.submit();
    // The first process stops before it ran the check.
    const second = fakePreflight();
    second.connect(SENTRY, ["event:read"]);
    const t = await setup({
      docs: [profile()],
      store: first.t.store,
      blobs: first.t.blobs,
      clock: first.t.clock,
      engine: { preflight: { check: second.check, server: (name) => SERVERS[name], actor: BOT } },
    });
    await t.drain();
    expect(first.broker.calls).toHaveLength(0);
    // Triage's check, then implement's: the run went on to its review.
    expect(second.calls.map((c) => c.stage.id)).toEqual(["triage", "implement"]);
    expect((await t.view(runId)).status).toBe("awaiting_approval");
  });

  /** A new engine on the first's store, blobs and clock: with a checker, or none (P2-F38, M5). */
  const restart = (
    first: Awaited<ReturnType<typeof world>>,
    check?: ReturnType<typeof fakePreflight>,
  ) =>
    setup({
      docs: [profile()],
      store: first.t.store,
      blobs: first.t.blobs,
      clock: first.t.clock,
      ...(check
        ? {
            engine: {
              preflight: { check: check.check, server: (name) => SERVERS[name], actor: BOT },
            },
          }
        : {}),
    });
  const leasesOf = async (t: Awaited<ReturnType<typeof setup>>, runId: string) =>
    (await t.events(runId)).filter((e) => e.type === "lease.granted").length;

  it("keeps a check that was pending when the engine restarts without its checker (P2-F38, M5)", async () => {
    const first = await world();
    const runId = await first.t.submit();
    // The first process stops before it ran the check; the next starts without a checker.
    const bare = await restart(first);
    await bare.drain();
    let v = await bare.view(runId);
    expect(v.current).toEqual({ kind: "preflight", stage: { id: "triage", attempt: 1 } });
    expect(v.status).toBe("queued");
    expect(v.reason).toBe("checking_connections");
    const said = (await bare.events(runId)).filter((e) => e.type === "run.status_changed").at(-1);
    expect((said?.payload as { detail?: string } | undefined)?.detail).toContain(
      "started without its connection check",
    );
    bare.clock.now += 300_000;
    await bare.drain();
    expect((await bare.view(runId)).current.kind).toBe("preflight");
    expect(await leasesOf(bare, runId)).toBe(0);
    // The checker is back, and finds the connection: only now does the attempt start.
    const back = fakePreflight();
    back.connect(SENTRY, ["event:read"]);
    const t = await restart(first, back);
    t.clock.now += 300_000;
    await t.drain();
    expect(back.calls.map((c) => c.stage.id)).toEqual(["triage", "implement"]);
    v = await t.view(runId);
    expect(v.status).toBe("awaiting_approval");
    expect(await leasesOf(t, runId)).toBe(2);
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("keeps a run blocked on a connection when the engine restarts without its checker (P2-F38, M5)", async () => {
    const first = await world();
    const runId = await first.t.submit();
    await first.t.drain();
    expect((await first.t.view(runId)).current).toMatchObject({
      kind: "blocked",
      reason: "needs_connection",
      connection: "sentry",
    });
    // Restarted without the checker, past the recheck: still blocked on the same connection, and
    // no lease is granted, however long it waits.
    const bare = await restart(first);
    for (let i = 0; i < 3; i++) {
      bare.clock.now += 60_000;
      await bare.drain();
    }
    let v = await bare.view(runId);
    expect(v.status).toBe("blocked");
    expect(v.current).toMatchObject({ reason: "needs_connection", connection: "sentry" });
    expect(await leasesOf(bare, runId)).toBe(0);
    // The checker is back, and the connection is still missing: still blocked.
    const back = fakePreflight();
    const t = await restart(first, back);
    t.clock.now += 60_000;
    await t.drain();
    expect(back.calls).toHaveLength(1);
    expect((await t.view(runId)).status).toBe("blocked");
    expect(await leasesOf(t, runId)).toBe(0);
    // Connected: the next check finds it, and the attempt starts.
    back.connect(SENTRY, ["event:read"]);
    t.clock.now += 60_000;
    await t.drain();
    v = await t.view(runId);
    expect(v.status).toBe("awaiting_approval");
    expect(await leasesOf(t, runId)).toBe(2);
    expect(
      (await t.events(runId)).filter(
        (e) =>
          e.type === "run.status_changed" &&
          (e.payload as { reason?: string }).reason === "needs_connection",
      ),
    ).toHaveLength(1);
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("never checks a run that entered no preflight, with or without a checker configured", async () => {
    // A profile with an MCP grant, but no checker: nothing waits for one, as in Phase 1.
    const t = await setup({ docs: [profile()] });
    const runId = await t.submit();
    await t.drain();
    expect((await t.view(runId)).status).toBe("awaiting_approval");
    expect(
      (await t.events(runId)).some(
        (e) =>
          e.type === "run.status_changed" &&
          (e.payload as { reason?: string }).reason === "checking_connections",
      ),
    ).toBe(false);
  });

  it("uses the agent identity as the actor when none is configured", async () => {
    const broker = fakePreflight();
    broker.connect(SENTRY, ["event:read"]);
    const t = await setup({
      docs: [profile()],
      engine: { preflight: { check: broker.check, server: (name) => SERVERS[name] } },
    });
    await t.submit();
    await t.drain();
    expect(broker.calls[0]?.actor).toBe(`${agent.kind}:${agent.id}`);
  });
});

describe("preflight properties", () => {
  const NAME = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/;

  it("names every resource with a valid Name, and keeps a Name as it is", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.webUrl(), fc.stringMatching(NAME)), (resource) => {
        const name = connectionName(resource);
        expect(NAME.test(name)).toBe(true);
        if (NAME.test(resource)) expect(name).toBe(resource);
      }),
    );
    expect(connectionName(SENTRY)).toBe("mcp.sentry.example");
    expect(connectionName("https://user@Tracker.Example:8443/mcp")).toBe("tracker.example");
    expect(connectionName("///")).toBe("unknown");
  });

  it("asks about each upstream resource once, with every scope its grants use", () => {
    const table: Record<string, { resource: string; scopes?: string[] }> = {
      a: { resource: "https://one.example/mcp", scopes: ["read"] },
      b: { resource: "https://one.example/mcp", scopes: ["write", "read"] },
      c: { resource: "https://two.example/mcp" },
    };
    fc.assert(
      fc.property(fc.array(fc.constantFrom("a", "b", "c", "d"), { maxLength: 8 }), (servers) => {
        const needs = needsOf(
          servers.map((server) => ({ server })),
          { server: (name) => table[name] },
        );
        const resources = needs.map((n) => n.resource);
        expect(new Set(resources).size).toBe(resources.length);
        expect(new Set(resources)).toEqual(new Set(servers.map((s) => table[s]?.resource ?? s)));
        for (const need of needs) {
          const wanted = servers
            .filter((s) => (table[s]?.resource ?? s) === need.resource)
            .flatMap((s) => table[s]?.scopes ?? []);
          expect(new Set(need.scopes)).toEqual(new Set(wanted));
          expect(new Set(need.scopes).size).toBe(need.scopes.length);
        }
      }),
    );
    expect(needsOf(undefined, { server: () => undefined })).toEqual([]);
  });

  it("round-trips the attempt and the check number through a timer id", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z][a-z0-9_]{0,20}$/),
        fc.integer({ min: 1, max: 99 }),
        fc.integer({ min: 1, max: 9999 }),
        (id, attempt, n) => {
          const stage = { id, attempt };
          expect(parsePreflightTimer(preflightTimerId("r_1", stage, n))).toEqual({ stage, n });
        },
      ),
    );
    expect(parsePreflightTimer("r_1:t3")).toBeUndefined();
    expect(parsePreflightTimer("r_1:open_pr:1:github.comment:retry:2")).toBeUndefined();
  });

  /**
   * Whatever the checks answer, in whatever order: an attempt is offered only by a check that
   * found nothing missing; a check that couldn't run never blocks; and the run is blocked exactly
   * while the last check that did run found something missing.
   */
  it("starts an attempt only on an empty check, whatever came before it", async () => {
    type Answer = "fail" | "missing" | "ok";
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom<Answer>("fail", "missing", "ok"), { minLength: 1, maxLength: 8 }),
        async (answers) => {
          const { t, broker, advance, leases } = await world();
          const runId = await t.submit();
          let blocked = false;
          let last: RequiredConnection[] | undefined;
          for (const [i, answer] of answers.entries()) {
            if (answer === "fail") broker.failNext(broker.unreachable());
            else if (answer === "ok") broker.connect(SENTRY, ["event:read"]);
            else broker.disconnect(SENTRY);
            // The first check is due at once; each later one within the longest wait.
            if (i === 0) await t.drain();
            else await advance(300_000);
            const calls = broker.calls.filter((c) => c.stage.id === "triage");
            last = calls.at(-1)?.needs;
            const v = await t.view(runId);
            if (answer === "ok") {
              expect(v.current.kind).not.toBe("preflight");
              expect(v.status).not.toBe("blocked");
              return;
            }
            if (answer === "missing") blocked = true;
            expect(await leases(runId)).toBe(0);
            expect(v.status).toBe(blocked ? "blocked" : "queued");
            expect(v.current.kind).toBe(blocked ? "blocked" : "preflight");
          }
          expect(last).toEqual([{ resource: SENTRY, scopes: ["event:read"] }]);
          expect((await t.checkLog()).matches).toBe(true);
        },
      ),
      { numRuns: 25 },
    );
  });
});

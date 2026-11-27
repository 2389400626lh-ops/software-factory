import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Principal } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import { afterEach, expect, it } from "vitest";
import {
  CLIENT_ASSERTION_TYPE,
  createMemoryVault,
  generateSigningKey,
  secret,
  serve,
  signClientAssertion,
  TOKEN_EXCHANGE_GRANT,
} from "../../broker/src/index.ts";
import type { DockerGatewayLaunch } from "../../mcp-gateway/src/index.ts";
import type { AgentStageRequest, LeaseId } from "../../workflow/src/contract.ts";
import type { AccessRecord } from "../../workflow/src/dispatch-records.ts";
import { setup as workflowSetup } from "../../workflow/test/fixture.ts";
import * as deployment from "../src/up-mcp.ts";

const issuer = "https://authorization.example";
const tracker = "https://tracker.example/mcp";
const review = "https://review.example/mcp";
const actor = "bot:test-team";
const stage = { id: "triage", attempt: 1 };
const grants = [
  { server: "tracker", tools: ["list"] },
  { server: "review", tools: ["list"] },
];
const profile = { name: "triage", spec: { mcp: grants, context: { budget_tokens: 100 } } };
const upstreams = [
  { server: "tracker", resource: tracker, grant: "requester" as const },
  { server: "review", resource: review },
].map((upstream) => ({
  ...upstream,
  scopes: ["read"],
  issuer,
  clientId: "test-client",
  tokenEndpoint: `${issuer}/token`,
}));

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
});

async function setup(
  overrides: Partial<deployment.McpWireOptions> = {},
  waitForExit = (_launch: number) => Promise.withResolvers<void>().promise,
) {
  const stateDir = overrides.stateDir ?? (await mkdtemp(join(tmpdir(), "sf-p2-f47-mcp-")));
  cleanup.push(() => rm(stateDir, { recursive: true, force: true }));
  const clientKey = await generateSigningKey();
  const gatewayKey = await generateSigningKey();
  const warnings: string[] = [];
  let launched: DockerGatewayLaunch | undefined;
  let listener: Awaited<ReturnType<typeof serve>> | undefined;
  let launches = 0;
  const refreshes: string[] = [];
  const mcp = await deployment.wireMcp({
    stateDir,
    team: "test-team",
    clientKey,
    gatewayKey,
    vault: createMemoryVault(),
    grants,
    upstreams,
    onError: (error) => warnings.push(error.message),
    async transport(_url, init) {
      const form = new URLSearchParams(await new Response(init.body).text());
      refreshes.push(form.get("refresh_token") ?? "");
      return Response.json({
        token_type: "Bearer",
        access_token: "test-token-access",
        expires_in: 20,
      });
    },
    gateway: {
      name: "sf-p2-f47-fake",
      network: "sf-p2-f47-fake-net",
      brokerHost: "127.0.0.1",
      docker: {
        async start(launch) {
          launched = launch;
          launches++;
          listener = await serve(() => new Response(null, { status: 401 }), {
            port: launch.publish.port,
          });
          return `fake-${launches}`;
        },
        async wait(_id, signal) {
          if (signal.aborted) return;
          const abort = Promise.withResolvers<void>();
          const end = () => abort.resolve();
          signal.addEventListener("abort", end, { once: true });
          try {
            await Promise.race([waitForExit(launches), abort.promise]);
          } finally {
            signal.removeEventListener("abort", end);
          }
        },
        async remove() {
          await listener?.close();
        },
      },
    },
    ...overrides,
  });
  cleanup.push(mcp.close);
  return {
    mcp,
    stateDir,
    warnings,
    refreshes,
    launch: () => launched,
    launches: () => launches,
    async connect(subject: string, resource: string, label: string) {
      await mcp.connect(
        { issuer, subject, resource },
        {
          refreshToken: secret(`test-token-${label}`),
          scopes: ["read"],
        },
      );
    },
    async exchange(token: string, resource: string, now: number) {
      const endpoint = /host: ([^\s]+)\n\s+path: \/token/.exec(
        launched?.config.contents ?? "",
      )?.[1];
      if (!endpoint) throw new Error("MCP broker endpoint missing");
      return fetch(`http://${endpoint}/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: TOKEN_EXCHANGE_GRANT,
          client_id: "factory-mcp-gateway",
          client_assertion_type: CLIENT_ASSERTION_TYPE,
          client_assertion: await signClientAssertion(gatewayKey, {
            clientId: "factory-mcp-gateway",
            audience: mcp.brokerIssuer,
            now: Math.floor(now / 1000),
          }),
          subject_token: token,
          subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
          resource,
        }),
      });
    },
  };
}

const requester = (id: string): Principal => ({ kind: "user", id });
const signal = () => new AbortController().signal;

it("uses requester and team grants independently in preflight and in one lease's exchanges", async () => {
  const now = 1_000_000;
  let world: Awaited<ReturnType<typeof workflowSetup>> | undefined;
  const f = await setup({
    now: () => now,
    async requester(runId) {
      const principal = (await world?.engine.view(runId))?.workItem.requester;
      return principal && ["alice", "bob"].includes(principal.id) ? principal : undefined;
    },
    async connectionsChanged() {
      await world?.engine.connectionsChanged();
    },
  });
  world = await workflowSetup({
    engine: { preflight: f.mcp.preflight },
    docs: [
      {
        file: ".factory/profiles/triage.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "TaskProfile",
          metadata: { name: profile.name },
          spec: { ...profile.spec, match: "true" },
        },
      },
    ],
  });
  const alice = await world.submit({ requester: requester("alice"), dedupeKey: "alice" });
  const bob = await world.submit({ requester: requester("bob"), dedupeKey: "bob" });
  await world.drain();
  expect((await world.view(alice)).current).toMatchObject({
    kind: "blocked",
    reason: "needs_connection",
    connection: "tracker",
  });
  expect((await world.view(bob)).current).toMatchObject({
    kind: "blocked",
    reason: "needs_connection",
    connection: "tracker",
  });
  const check = (runId: string, resource: string) =>
    f.mcp.preflight.check.check(
      { runId, stage, actor, needs: [{ resource, scopes: ["read"] }] },
      signal(),
    );
  await f.connect("user:alice", tracker, "alice-tracker");
  await f.connect("user:alice", review, "alice-review");
  await world.drain();
  expect((await world.view(alice)).current).toMatchObject({
    kind: "blocked",
    reason: "needs_connection",
    connection: "review",
  });
  expect((await world.view(bob)).current).toMatchObject({
    kind: "blocked",
    reason: "needs_connection",
    connection: "tracker",
  });
  expect(await check(bob, tracker)).toMatchObject({
    ok: true,
    value: [{ subject: "user:bob", scope: "own", reason: "needs_connection" }],
  });
  expect(await check(alice, review)).toMatchObject({
    ok: true,
    value: [{ subject: actor, scope: "team", reason: "needs_connection" }],
  });
  expect(await check("unknown", tracker)).toMatchObject({
    ok: true,
    value: [{ subject: actor, scope: "team", reason: "needs_connection" }],
  });
  await f.connect(actor, tracker, "team-tracker");
  await f.connect(actor, review, "team-review");
  await world.drain();
  expect((await world.view(alice)).status).toBe("awaiting_approval");
  expect((await world.view(bob)).current).toMatchObject({
    kind: "blocked",
    reason: "needs_connection",
    connection: "tracker",
  });
  expect(await check("unknown", tracker)).toEqual({ ok: true, value: [] });
  const opened = await f.mcp.openAttempt(
    { runId: alice, profile },
    {
      id: "alice-lease",
      grantedAt: now,
      expiresAt: now + 30_000,
      cap: now + 600_000,
    },
  );
  if (!opened) throw new Error("MCP binding missing");
  const binding = opened.bindSandbox({
    ttlMs: 30_000,
    network: { mode: "allowlist", allow: [new URL(opened.mcpServers.gateway ?? "").host] },
  }).secretBindings?.[0];
  const token = binding && (await f.mcp.resolveSecret(binding));
  if (!token) throw new Error("MCP token missing");
  expect((await f.exchange(token, tracker, now)).status).toBe(200);
  expect((await f.exchange(token, review, now)).status).toBe(200);
  expect(f.refreshes).toEqual(["test-token-alice-tracker", "test-token-team-review"]);
  opened.close();
});

it("cleans stale launch directories while preserving broker state", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "sf-p2-f47-stale-"));
  const state = join(stateDir, "mcp");
  try {
    await mkdir(join(state, "launch-crashed"), { recursive: true });
    await mkdir(join(state, "registrations"));
    await setup({ stateDir });
    const files = await readdir(state);
    expect(files).toContain("registrations");
    expect(files).not.toContain("launch-crashed");
    expect(files.filter((name) => name.startsWith("launch-"))).toHaveLength(1);
  } finally {
    // setup owns cleanup after it succeeds.
    if (!cleanup.length) await rm(stateDir, { recursive: true, force: true });
  }
});

it("reports unavailable preflight, refuses bindings and warns once after exhausting restarts", async () => {
  const exit = Promise.withResolvers<void>();
  const f = await setup({}, () => exit.promise);
  await f.connect(actor, tracker, "team-tracker");
  await f.connect(actor, review, "team-review");
  const check = () =>
    f.mcp.preflight.check.check(
      {
        runId: "test-run",
        stage,
        actor,
        needs: [tracker, review].map((resource) => ({ resource, scopes: ["read"] })),
      },
      signal(),
    );
  expect(await check()).toEqual({ ok: true, value: [] });
  exit.resolve();
  expect(await f.mcp.gatewayExit).toMatchObject({ ok: false, error: { code: "restart_limit" } });
  expect(f.launches()).toBe(4);
  expect(await check()).toMatchObject({
    ok: false,
    error: { code: "mcp_preflight_unavailable" },
  });
  const now = Date.now();
  const lease = { id: "fresh-lease", grantedAt: now, expiresAt: now + 30_000, cap: now + 600_000 };
  const open = () => f.mcp.openAttempt({ runId: "test-run", profile }, lease);
  await expect(open()).rejects.toMatchObject({ code: "unavailable" });
  await expect(open()).rejects.toMatchObject({ code: "unavailable" });
  expect(f.warnings).toEqual(["MCP gateway stopped (restart_limit)"]);
}, 10_000);

it("recovers the gateway and preflight after a transient lookup error on restart", async () => {
  const exit = Promise.withResolvers<void>();
  const restarted = Promise.withResolvers<void>();
  let trackerLookups = 0;
  const f = await setup(
    {
      async gatewayLookup(host) {
        if (host === "review.example") return [{ address: "8.8.8.8" }];
        trackerLookups++;
        if (trackerLookups === 2)
          throw Object.assign(new Error("Lookup failed"), { code: "EAI_AGAIN" });
        return [{ address: trackerLookups === 1 ? "1.1.1.1" : "1.0.0.1" }];
      },
    },
    (launch) => {
      if (launch === 1) return exit.promise;
      restarted.resolve();
      return Promise.withResolvers<void>().promise;
    },
  );
  await f.connect(actor, tracker, "team-tracker");
  await f.connect(actor, review, "team-review");
  const check = () =>
    f.mcp.preflight.check.check(
      {
        runId: "test-run",
        stage,
        actor,
        needs: [tracker, review].map((resource) => ({ resource, scopes: ["read"] })),
      },
      signal(),
    );
  expect(await check()).toEqual({ ok: true, value: [] });
  exit.resolve();
  await Promise.race([restarted.promise, f.mcp.gatewayExit]);
  expect(f.launches()).toBe(2);
  expect(trackerLookups).toBe(3);
  expect(f.launch()?.hostPins).toContainEqual({ hostname: "tracker.example", address: "1.0.0.1" });
  expect(await check()).toEqual({ ok: true, value: [] });
  expect(f.warnings).toEqual([]);
}, 10_000);

it("keeps the gateway up on its last pins while a relaunch's lookups keep failing (P2-R3i L1)", async () => {
  const exit = Promise.withResolvers<void>();
  let trackerLookups = 0;
  const f = await setup(
    {
      async gatewayLookup(host) {
        if (host === "review.example") return [{ address: "8.8.8.8" }];
        if (++trackerLookups > 1)
          throw Object.assign(new Error("Lookup failed"), { code: "EAI_AGAIN" });
        return [{ address: "1.1.1.1" }];
      },
    },
    (launch) => (launch === 1 ? exit.promise : Promise.withResolvers<void>().promise),
  );
  exit.resolve();
  // One failed lookup is retried; the second in a row relaunches on the pins that passed.
  for (let i = 0; i < 200 && f.launches() < 2; i++) await new Promise((r) => setTimeout(r, 10));
  expect(f.launches()).toBe(2);
  expect(trackerLookups).toBe(3);
  expect(f.launch()?.hostPins).toContainEqual({ hostname: "tracker.example", address: "1.1.1.1" });
  expect(
    await Promise.race([
      f.mcp.gatewayExit.then(() => "stopped"),
      new Promise((r) => setTimeout(() => r("running"), 300)),
    ]),
  ).toBe("running");
}, 10_000);

it("refuses to start when the first launch's lookup fails: there are no pins to reuse", async () => {
  await expect(
    setup(
      {
        async gatewayLookup(host) {
          if (host === "review.example") return [{ address: "8.8.8.8" }];
          throw Object.assign(new Error("Lookup failed"), { code: "EAI_AGAIN" });
        },
      },
      () => Promise.withResolvers<void>().promise,
    ),
  ).rejects.toThrow(/DNS lookup failed/);
}, 10_000);

it("refreshes gateway host pins on restart and refuses an unsafe replacement answer", async () => {
  const exit = Promise.withResolvers<void>();
  let trackerLookups = 0;
  const f = await setup(
    {
      async gatewayLookup(host) {
        if (host === "review.example") return [{ address: "8.8.8.8" }];
        trackerLookups++;
        if (trackerLookups === 1) return [{ address: "1.1.1.1" }];
        if (trackerLookups === 2) return [{ address: "1.0.0.1" }];
        return [{ address: "1.0.0.1" }, { address: "127.0.0.1" }];
      },
    },
    () => exit.promise,
  );
  expect(f.launch()?.hostPins).toContainEqual({ hostname: "tracker.example", address: "1.1.1.1" });
  exit.resolve();
  const result = await f.mcp.gatewayExit;
  expect(f.launch()?.hostPins).toContainEqual({ hostname: "tracker.example", address: "1.0.0.1" });
  expect(f.launches()).toBe(2);
  expect(trackerLookups).toBe(3);
  expect(result).toEqual({ ok: false, error: { code: "start_failed" } });
}, 10_000);

it("pins the checked gateway peers and refuses a mixed public/private DNS result", async () => {
  const resolved: string[] = [];
  const f = await setup({
    gatewayLookup: async (host: string) => {
      resolved.push(host);
      return [{ address: host === "tracker.example" ? "1.1.1.1" : "8.8.8.8" }];
    },
  });
  expect(resolved.sort()).toEqual(["review.example", "tracker.example"]);
  expect(f.launch()?.hostPins).toEqual([
    { hostname: "tracker.example", address: "1.1.1.1" },
    { hostname: "review.example", address: "8.8.8.8" },
  ]);
  await expect(
    setup({
      gatewayLookup: async () => [{ address: "1.1.1.1" }, { address: "127.0.0.1" }],
    }),
  ).rejects.toThrow("MCP upstream DNS refused");
});

function localRequest(branch: string) {
  return { runId: "local-run", stage: { ...stage, branch }, profile } as AgentStageRequest;
}

function assignment(branch: string) {
  const fence: Fence = {
    stream: `run:local-run:${branch}`,
    holder: "local",
    epoch: 1,
    generation: 1,
  };
  const id: LeaseId = `local-run:${branch}:1:g1e1`;
  return { leaseId: id, fence };
}

it("looks up sibling assignments by their lease ID and refreshed deadline and refuses a replaced fence", async () => {
  const original = 1_000_000;
  let now = original;
  const firstRead = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let pause = true;
  const vault = createMemoryVault();
  const f = await setup({
    now: () => now,
    vault: {
      ...vault,
      async get(key) {
        if (pause) {
          pause = false;
          firstRead.resolve();
          await resume.promise;
        }
        return vault.get(key);
      },
    },
  });
  await f.connect(actor, tracker, "team-tracker");
  await f.connect(actor, review, "team-review");
  const a = assignment("b1");
  const b = assignment("b2");
  const records = new Map(
    [a, b].map((held, index) => {
      const request = localRequest(`b${index + 1}`);
      return [
        held.leaseId,
        {
          ...held,
          runId: request.runId,
          stage: request.stage,
          grantedAt: original,
          cap: original + 600_000,
        } as AccessRecord,
      ] as const;
    }),
  );
  const read: string[] = [];
  let expiresAt = original + 10_000;
  let replaced: Fence | undefined;
  const hook = deployment.localMcpHook(f.mcp, {
    async record(id) {
      read.push(id);
      return records.get(id);
    },
    async expiresAt(fence) {
      return fence === replaced ? undefined : expiresAt;
    },
  });
  const sandboxes = {
    docker: {
      provider: {
        capabilities: () => ({ secretInjection: true, egressControl: true }),
        create: () => {
          throw new Error("there is no sandbox in this test");
        },
        list: async () => [],
      },
    },
  } as unknown as Parameters<typeof hook>[1];
  const pending = hook(localRequest("b2"), sandboxes, signal(), b);
  await firstRead.promise;
  now = original + 11_000;
  expiresAt = original + 30_000;
  resume.resolve();
  const opened = await pending;
  if (!opened) throw new Error("renewed assignment did not get MCP");
  expect(read.every((id) => id === b.leaseId)).toBe(true);
  expect(read.length).toBeGreaterThan(1);
  expect(f.mcp.leaseAccess.renewLease("local-run", b.leaseId, expiresAt / 1000)).toEqual({
    status: "renewed",
    expiresAt: expiresAt / 1000,
  });
  const sibling = await hook(localRequest("b1"), sandboxes, signal(), a);
  expect(sibling).toBeDefined();
  await expect(hook(localRequest("b1"), sandboxes, signal(), b)).rejects.toThrow("lease");
  // Replace the assignment between registration and the final installation check.
  let checks = 0;
  const old = { ...a, leaseId: "local-run:b1:1:g2e1" as LeaseId };
  records.set(old.leaseId, { ...(records.get(a.leaseId) as AccessRecord), ...old });
  const replaceDuringSetup = deployment.localMcpHook(f.mcp, {
    record: async (id) => records.get(id),
    async expiresAt(fence) {
      if (++checks === 3) replaced = fence;
      return fence === replaced ? undefined : expiresAt;
    },
  });
  await expect(replaceDuringSetup(localRequest("b1"), sandboxes, signal(), old)).rejects.toThrow(
    "lease",
  );
  expect(f.mcp.leaseAccess.renewLease("local-run", old.leaseId, expiresAt / 1000)).toEqual({
    status: "ended",
  });
  opened.close();
  sibling?.close();
}, 10_000);

const dockerTest = process.env.MCP_UP_SUITE === "1" ? it : it.skip;
dockerTest(
  "sweeps the labelled Docker container and network on restart after SIGKILL",
  async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "sf-p2-f47-crash-"));
    const prefix = `sf-p2-f47-crash-${randomUUID().slice(0, 8)}`;
    const label = `agentrail.coordinator=${prefix}`;
    const docker = async (...args: string[]) =>
      (await promisify(execFile)("docker", args)).stdout.trim().split(/\s+/).filter(Boolean);
    const settings = {
      stateDir,
      team: "test-team",
      coordinatorId: prefix,
      gatewayPrefix: prefix,
      grants,
      upstreams,
    };
    const child = spawn(
      process.execPath,
      [
        "--eval",
        `
    import { wireMcp } from ${JSON.stringify(new URL("../src/up-mcp.ts", import.meta.url).href)};
    import { createMemoryVault, generateSigningKey } from ${JSON.stringify(new URL("../../broker/src/index.ts", import.meta.url).href)};
    await wireMcp({
      ...${JSON.stringify(settings)},
      clientKey: await generateSigningKey(),
      vault: createMemoryVault(),
      gatewayLookup: async () => [{ address: "1.1.1.1" }],
    });
    console.log("ready");
  `,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const ended = new Promise<void>((resolve) => child.once("close", () => resolve()));
    try {
      const ready = Promise.withResolvers<void>();
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (chunk.includes("ready")) ready.resolve();
      });
      await Promise.race([
        ready.promise,
        ended.then(() => {
          throw new Error("MCP child ended before readiness");
        }),
      ]);
      child.kill("SIGKILL");
      await ended;
      const previous = await docker("ps", "-aq", "--filter", `name=${prefix}`);
      expect(previous).toHaveLength(1);

      const next = await deployment.wireMcp({
        ...settings,
        clientKey: await generateSigningKey(),
        vault: createMemoryVault(),
        gatewayLookup: async () => [{ address: "1.1.1.1" }],
      });
      try {
        const filter = ["--filter", `label=${label}`];
        const containers = await docker("ps", "-aq", ...filter);
        expect(containers).toHaveLength(1);
        expect(containers).not.toEqual(previous);
        expect(await docker("network", "ls", "-q", ...filter)).toHaveLength(1);
        expect(await docker("ps", "-aq", "--filter", `name=${prefix}`)).toEqual(containers);
        expect(await docker("network", "ls", "-q", "--filter", `name=${prefix}`)).toHaveLength(1);
        expect(
          await docker(
            "inspect",
            "--format",
            "{{json .HostConfig.ExtraHosts}}",
            containers[0] ?? "",
          ),
        ).toEqual(['["tracker.example:1.1.1.1","review.example:1.1.1.1"]']);
        expect(
          (await readdir(join(stateDir, "mcp"))).filter((name) => name.startsWith("launch-")),
        ).toHaveLength(1);
      } finally {
        await next.close();
      }
    } finally {
      child.kill("SIGKILL");
      await ended;
      const byName = ["--filter", `name=${prefix}`];
      const containers = await docker("ps", "-aq", ...byName);
      if (containers.length) await docker("rm", "-f", ...containers);
      const networks = await docker("network", "ls", "-q", ...byName);
      if (networks.length) await docker("network", "rm", ...networks);
      await rm(stateDir, { recursive: true, force: true });
    }
  },
  120_000,
);

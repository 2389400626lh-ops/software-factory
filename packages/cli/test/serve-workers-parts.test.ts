/**
 * The pieces of `factory up --serve-workers`, `factory worker` and `factory replica` that need no
 * process: their command lines, the coordinator's identity, the startup refusals (ADR-0018), the
 * node list, and lease tokens kept across a coordinator restart.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engine } from "@agentrail/core";
import {
  type AccessRecord,
  type GitProxy,
  type LeaseAccess,
  leaseRecords,
  memoryStore,
  type WorkerGrant,
} from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import {
  coordinatorIdentity,
  keepCoordinatorNode,
  nodeIdFromHost,
} from "../src/coordinator-identity.ts";
import { run } from "../src/main.ts";
import { replicaDomain, statusLine } from "../src/replica.ts";
import { parseReplicaArgs } from "../src/replica-args.ts";
import { parseUpArgs } from "../src/up-args.ts";
import { startModelProxy } from "../src/up-model-proxy.ts";
import {
  checkAuthority,
  gitReach,
  nodeList,
  type ServeWorkersPlan,
  serveWorkersAccess,
  showAddress,
  surfaceLostAccess,
} from "../src/up-serve-workers.ts";
import { parseCoordinator, parseWorkerArgs } from "../src/worker-args.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p2-20-parts-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("factory up --serve-workers on the command line", () => {
  it("needs --agents, and its flags need it", () => {
    expect(parseUpArgs(["--serve-workers"])).toEqual({
      ok: false,
      message: "--serve-workers requires --agents",
    });
    expect(parseUpArgs(["--agents", "--node", "mini"])).toMatchObject({ ok: false });
    expect(parseUpArgs(["--agents", "--serve-workers", "--sync-port", "7400"])).toMatchObject({
      ok: false,
      message: expect.stringContaining("--tailnet-socket"),
    });
    expect(
      parseUpArgs(["--agents", "--serve-workers", "--dev-unsafe-local-sandbox"]),
    ).toMatchObject({ ok: false, message: expect.stringContaining("factory worker") });
    expect(
      parseUpArgs([
        "--agents",
        "--serve-workers",
        "--node",
        "mini",
        "--tailnet-socket",
        "/run/fn.sock",
        "--sync-port",
        "7400",
        "--web-port",
        "8080",
      ]),
    ).toMatchObject({
      ok: true,
      args: {
        serveWorkers: true,
        node: "mini",
        tailnetSocket: "/run/fn.sock",
        syncPort: 7400,
        webPort: 8080,
      },
    });
    expect(
      parseUpArgs(["--agents", "--serve-workers", "--tailnet-socket", "/s", "--sync-port", "7351"]),
    ).toMatchObject({ ok: false, message: expect.stringContaining("must differ") });
  });

  it("leaves factory up without it as it was", () => {
    expect(parseUpArgs(["--agents"])).toMatchObject({ ok: true });
    const parsed = parseUpArgs(["--agents"]);
    expect(parsed !== "help" && parsed.ok && parsed.args.serveWorkers).toBeFalsy();
  });
});

describe("factory worker and factory replica on the command line", () => {
  it("reads a coordinator's address: a Unix socket, a tailnet host, an HTTPS origin", () => {
    expect(parseCoordinator("unix:/tmp/s/sync.sock")).toEqual({
      transport: "unix",
      socketPath: "/tmp/s/sync.sock",
    });
    expect(parseCoordinator("mini")).toEqual({ transport: "tailnet", host: "mini", port: 7350 });
    expect(parseCoordinator("mini.tail1234.ts.net:7400")).toEqual({
      transport: "tailnet",
      host: "mini.tail1234.ts.net",
      port: 7400,
    });
    expect(parseCoordinator("https://factory.example.com")).toEqual({
      transport: "https",
      origin: "https://factory.example.com",
    });
    expect(parseCoordinator("unix:")).toBeUndefined();
    expect(parseCoordinator("not a host")).toBeUndefined();
    expect(parseCoordinator("https://u:p@factory.example.com")).toBeUndefined();
  });

  it("factory worker needs its coordinator and pools, and the tailnet needs factory-net", () => {
    expect(parseWorkerArgs(["--pool", "laptop"])).toMatchObject({ ok: false });
    expect(parseWorkerArgs(["--coordinator", "unix:/s.sock"])).toMatchObject({
      ok: false,
      message: expect.stringContaining("--pool"),
    });
    expect(
      parseWorkerArgs(["--coordinator", "unix:/s.sock", "--pool", "laptop", "--capacity", "2"]),
    ).toMatchObject({
      ok: true,
      args: { pools: ["laptop"], capacity: 2, coordinator: { transport: "unix" } },
    });
    expect(parseWorkerArgs(["--coordinator", "mini", "--pool", "laptop"])).toMatchObject({
      ok: false,
      message: expect.stringContaining("--tailnet-socket"),
    });
    expect(
      parseWorkerArgs(["--coordinator", "mini", "--pool", "laptop", "--tailnet-socket", "/fn"]),
    ).toMatchObject({ ok: false, message: expect.stringContaining("--relay") });
    expect(
      parseWorkerArgs([
        "--coordinator",
        "mini",
        "--pool",
        "laptop",
        "--tailnet-socket",
        "/fn",
        "--relay",
        "http://127.0.0.1:7500",
      ]),
    ).toMatchObject({ ok: true, args: { relay: "http://127.0.0.1:7500" } });
    // A worker's sandboxes need factory-net's data plane: an HTTPS coordinator serves replicas.
    expect(
      parseWorkerArgs(["--coordinator", "https://factory.example.com", "--pool", "laptop"]),
    ).toMatchObject({ ok: false, message: expect.stringContaining("data plane") });
  });

  for (const [flag, args] of [
    ["--relay", ["--coordinator", "mini", "--tailnet-socket", "/fn"]],
    ["--model-proxy", ["--coordinator", "unix:/s.sock"]],
  ] as const) {
    for (const url of [
      "http://10.0.0.5:7400",
      "http://coord.lan:7310",
      "http://127.0.0.1",
      "http://127.1:7310",
      "http://user@127.0.0.1:7310",
      "http://127.0.0.1:7310/path",
      "http://localhost:0",
      "http://localhost:65536",
      "http://localhost:7310?",
    ]) {
      it(`refuses ${flag} ${url}`, () => {
        expect(parseWorkerArgs([...args, "--pool", "laptop", flag, url])).toMatchObject({
          ok: false,
          message: expect.stringContaining(flag),
        });
      });
    }

    for (const host of ["127.0.0.1", "[::1]", "localhost"]) {
      it(`accepts ${flag} on ${host}`, () => {
        expect(
          parseWorkerArgs([...args, "--pool", "laptop", flag, `http://${host}:7310/`]),
        ).toMatchObject({
          ok: true,
        });
      });
    }
  }

  it("routes HTTPS worker token requests to the coordinator for admission", () => {
    expect(parseArgs(["node", "token", "worker", "laptop"])).toMatchObject({
      command: "node",
      args: { kind: "token", role: "worker", pools: ["laptop"] },
    });
  });

  it("factory replica takes --rebuild and an owner", () => {
    expect(
      parseReplicaArgs(["--coordinator", "unix:/s.sock", "--rebuild", "--owner", "alice.chen"]),
    ).toMatchObject({
      ok: true,
      args: { rebuild: true, owner: "alice.chen", port: 7348 },
    });
    expect(parseReplicaArgs(["--rebuild"])).toMatchObject({ ok: false });
    expect(
      parseReplicaArgs(["--coordinator", "https://factory.example.com", "--node", "x"]),
    ).toMatchObject({ ok: false });
  });

  it("are commands of the binary", () => {
    expect(parseArgs(["worker", "--coordinator", "unix:/s", "--pool", "p"])).toMatchObject({
      command: "worker",
    });
    expect(parseArgs(["replica", "--coordinator", "unix:/s"])).toMatchObject({
      command: "replica",
    });
    expect(run(["worker", "--coordinator", "unix:/s", "--pool", "p"], { cwd: dir })).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("runs only from the factory binary"),
    });
    const help = run(["--help"], { cwd: dir }).stdout;
    expect(help).toContain("factory worker --coordinator");
    expect(help).toContain("factory replica --coordinator");
    expect(help).toContain("--serve-workers");
  });
});

describe("the coordinator's identity", () => {
  it("keeps its node id in the state directory, and names the machine, not the directory", () => {
    const first = coordinatorIdentity(dir, {
      host: () => "Mac Mini.local",
      key: () => "machine:a",
    });
    expect(first).toEqual({
      ok: true,
      value: { coordinator: "Mac-Mini.local", key: "machine:a", kept: false },
    });
    // Deriving it wrote nothing (P2-R2d N10): the name is kept once the store admits it.
    const file = join(dir, "coordinator.json");
    expect(existsSync(file)).toBe(false);
    keepCoordinatorNode(dir, "Mac-Mini.local");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).not.toContain("machine:a");
    // Restarted: the same node; on another machine (a copied directory), another key.
    expect(coordinatorIdentity(dir, { host: () => "renamed", key: () => "machine:b" })).toEqual({
      ok: true,
      value: { coordinator: "Mac-Mini.local", key: "machine:b", kept: true },
    });
    // --node names another candidate: the store decides (admitCoordinator), not this file.
    expect(coordinatorIdentity(dir, { node: "other", key: () => "machine:b" })).toMatchObject({
      ok: true,
      value: { coordinator: "other", kept: false },
    });
    expect(nodeIdFromHost("--")).toBe("coordinator");
  });

  it("shows addresses as a person writes them", () => {
    expect(showAddress({ transport: "unix", socketPath: "/s/sync.sock" })).toBe(
      "unix:/s/sync.sock",
    );
    expect(showAddress({ transport: "tailnet", host: "mini", port: 7350 })).toBe("mini:7350");
    expect(showAddress({ transport: "https", origin: "https://f.example" })).toBe(
      "https://f.example",
    );
  });
});

describe("the startup refusals (ADR-0018)", () => {
  const identity = (key: string) => ({ coordinator: "mini", key });
  const coreOn = (store: ReturnType<typeof memoryStore>, key?: string) =>
    engine(store, "workflow", replicaDomain(), Date.now, key ? { identity: identity(key) } : {});

  it("binds a new store to this coordinator, and starts it again", async () => {
    const store = memoryStore();
    await checkAuthority({ core: coreOn(store, "machine:a") } as never, identity("machine:a"));
    await checkAuthority({ core: coreOn(store, "machine:a") } as never, identity("machine:a"));
  });

  it("refuses a store promoted in solo mode, before binding or writing anything", async () => {
    const store = memoryStore();
    const solo = coreOn(store);
    expect(await solo.leases.promote()).toMatchObject({ ok: true });
    await expect(
      checkAuthority({ core: coreOn(store, "machine:a") } as never, identity("machine:a")),
    ).rejects.toThrow(/promoted in solo mode \(its lease generation is 2\)/);
    // Still a solo store: solo mode keeps working on it.
    await checkAuthority({ core: coreOn(store) } as never, undefined);
  });

  it("refuses a store bound to another machine's coordinator, and a solo start on a team's", async () => {
    const store = memoryStore();
    await checkAuthority({ core: coreOn(store, "machine:a") } as never, identity("machine:a"));
    await expect(
      checkAuthority({ core: coreOn(store, "machine:b") } as never, identity("machine:b")),
    ).rejects.toThrow(/bound to another coordinator/);
    await expect(checkAuthority({ core: coreOn(store) } as never, undefined)).rejects.toThrow(
      /factory up --agents --serve-workers/,
    );
  });
});

describe("the node list", () => {
  it("shows workers as the routes admitted them, and how long ago they were heard from", async () => {
    const clock = { now: 1_000_000 };
    const list = nodeList(1000, () => clock.now);
    const calls: string[] = [];
    const service = list.observe({
      admit: (worker: string) => calls.push(`admit ${worker}`),
      hello: async (worker: string) => {
        calls.push(`hello ${worker}`);
        return { ok: true, value: {} };
      },
      claim: async () => ({ ok: true, value: null }),
    } as never);
    const grant: WorkerGrant = {
      key: "unix:501",
      pools: ["laptop"],
      tags: [],
      relay: false,
      trusted: false,
    };
    service.admit("box-1", grant);
    await service.hello("box-1", {
      protocol: 1,
      version: "0.2.0",
      pools: ["laptop"],
      providers: ["docker"],
      harnesses: ["claude-code"],
      capacity: { agents: 2 },
    });
    expect(calls).toEqual(["admit box-1", "hello box-1"]);
    expect(list.nodes()).toEqual([
      expect.objectContaining({
        id: "box-1",
        key: "unix:501",
        roles: ["worker"],
        transport: "unix",
        pools: ["laptop"],
        version: "0.2.0",
        capacity: { agents: 2, free: 2 },
        state: "connected",
      }),
    ]);
    clock.now += 5000;
    expect(list.nodes()[0]?.state).toBe("stale");
    clock.now += 3_600_000;
    expect(list.nodes()[0]?.state).toBe("gone");
  });

  // P2-R2a H1: a Unix Docker worker was given a bridge session, which its gateway refuses.
  it("puts every worker's git session on loopback: a relayed one's, and a Docker box's on this host", () => {
    const request = (type: string) =>
      ({ pool: { name: "p", spec: { providers: [{ type }] } } }) as never;
    const grant = (relay: boolean) => ({ relay }) as WorkerGrant;
    expect(gitReach(request("docker"), grant(true))).toBe("loopback");
    expect(gitReach(request("docker"), grant(false))).toBe("loopback");
    expect(gitReach(request("ssh"), grant(false))).toBe("loopback");
    expect(gitReach(request("local"), grant(false))).toBe("loopback");
  });

  it("says a replica's state in a sentence", () => {
    expect(statusLine({ state: "copying" })).toMatch(/nothing is served/);
    expect(
      statusLine({
        state: "stopped",
        error: { code: "fork", message: "another chain" },
      }),
    ).toMatch(/--rebuild/);
  });
});

describe("lease tokens across a coordinator restart", () => {
  it("are recognized again from their records, and never written down whole", async () => {
    const leaseFile = join(dir, "model-leases.json");
    const options = {
      env: { ANTHROPIC_API_KEY: "test-token-anthropic" },
      leaseFile,
      live: async () => true,
      fetch: (async () =>
        Response.json({ usage: { input_tokens: 1, output_tokens: 1 } })) as unknown as typeof fetch,
    };
    const source = {
      runConfig: async () => ({
        limits: {},
        workflow: {
          definition: { spec: { stages: [] } },
          factoryDefaults: {},
          gates: {},
          agents: {},
        } as never,
      }),
    };
    const before = await startModelProxy(options);
    const port = before.url;
    const minted = await before.leaseTokens(source).mint({
      id: "mt:r_1:implement:1:g1e1",
      runId: "r_1",
      leaseId: "r_1:implement:1:g1e1",
      expiresAt: Date.now() + 60_000,
      cap: Date.now() + 600_000,
    });
    if (!minted.ok) throw new Error(minted.error.message);
    const kept = readFileSync(leaseFile, "utf8");
    expect(kept).toContain("mt:r_1:implement:1:g1e1");
    expect(kept).not.toContain(minted.value.token);
    expect(statSync(leaseFile).mode & 0o777).toBe(0o600);
    // The process dies without revoking anything; the next one reads the records, and listens
    // where the first one did.
    await before.close();
    const after = await startModelProxy(options);
    expect(after.url).toBe(port);
    expect(await after.registry.lookup(minted.value.token)).toMatchObject({
      ok: true,
      lease: { leaseId: "r_1:implement:1:g1e1" },
    });
    await after.leaseTokens(source).revoke("mt:r_1:implement:1:g1e1");
    expect(readFileSync(leaseFile, "utf8")).not.toContain("mt:r_1");
    await after.close();
  });

  // P2-R2a H6: the restored token had its full allowance back.
  it("keep the run's spend: 70 of 100 tokens spent leaves 30 after a restart", async () => {
    const leaseFile = join(dir, "model-leases.json");
    let output = 70;
    const options = {
      env: { ANTHROPIC_API_KEY: "test-token-anthropic" },
      leaseFile,
      maxTokensPerRun: 100,
      live: async () => true,
      fetch: (async () =>
        Response.json({
          usage: { input_tokens: 0, output_tokens: output },
        })) as unknown as typeof fetch,
    };
    const source = {
      runConfig: async () => ({
        limits: {},
        workflow: {
          definition: { spec: { stages: [{ id: "implement", kind: "agent" }] } },
          factoryDefaults: {},
          gates: {},
          agents: {},
        } as never,
      }),
    };
    // A request asks for `max` output tokens, on a connection of its own (the proxy restarts on
    // the same port, and a pooled connection to the old one is gone).
    const body = (max: number) => JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: max });
    const ask = (url: string, token: string, max: number) =>
      new Promise<number>((resolve, reject) => {
        const req = request(
          `${url}/anthropic/v1/messages`,
          {
            method: "POST",
            agent: false,
            headers: { "x-api-key": token, "content-type": "application/json" },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end(body(max));
      });
    const before = await startModelProxy(options);
    const lease = (n: number) => ({
      id: `mt:r_1:implement:${n}:g1e${n}`,
      runId: "r_1",
      leaseId: `r_1:implement:${n}:g1e${n}`,
      expiresAt: Date.now() + 60_000,
      cap: Date.now() + 600_000,
    });
    const tokens = before.leaseTokens(source);
    const one = await tokens.mint(lease(1));
    const two = await tokens.mint(lease(2));
    if (!one.ok || !two.ok) throw new Error("not minted");
    // The input a request is reserved for: its body's size, 3 bytes a token.
    const input = (max: number) => Math.ceil(body(max).length / 3);
    expect(await ask(before.url, one.value.token, 1)).toBe(200);
    const spent = 70;
    output = 1;
    // 70 spent: 70 more doesn't fit, for either lease of the run.
    expect(before.registry.summary("r_1")).toMatchObject({ tokens: spent });
    expect(await ask(before.url, two.value.token, 70)).toBe(402);
    await before.close();
    const after = await startModelProxy(options);
    // As `factory up` does at its start: the restored run's account is checked against its
    // recorded spend before it spends (P2-R2d N2).
    after.leaseTokens(source);
    // The same answer after the restart, for both restored tokens.
    expect(after.registry.summary("r_1")).toMatchObject({ tokens: spent });
    expect(await ask(after.url, one.value.token, 70)).toBe(402);
    expect(await ask(after.url, two.value.token, 70)).toBe(402);
    const left = 100 - spent - input(10);
    expect(await ask(after.url, two.value.token, left + 1)).toBe(402);
    expect(await ask(after.url, two.value.token, left)).toBe(200);
    await after.close();
  });
});

// P2-R2a H3: renewing a missing grant never put it back, and the worker wasn't told.
describe("a renewal whose access is gone", () => {
  const notFound = { ok: false as const, error: { code: "not_found", message: "gone" } };
  const unreachable = { ok: false as const, error: { code: "unreachable", message: "down" } };
  function access(answers: { git?: object; plane?: object; model?: object }) {
    const store = memoryStore();
    const revocations: [string, number | undefined][] = [];
    const plan = {
      identity: { coordinator: "coord", key: "k" },
      socketPath: "/tmp/none.sock",
      tailnet: {
        dataPlane: {
          start: async () => ({ ok: true }),
          stop: async () => ({ ok: true }),
          installGrant: async () => ({ ok: true, value: undefined }),
          renewGrant: async () => answers.plane ?? { ok: true, value: undefined },
          async revokeGrant(id: string, cap?: number) {
            revocations.push([id, cap]);
            return { ok: true, value: undefined };
          },
        },
      },
    } as unknown as ServeWorkersPlan;
    const git = {
      open: async () => ({ ok: true }),
      pushes: async () => ({ ok: true, value: [] }),
      close: async () => {},
      extend: async () => answers.git ?? { ok: true, value: { expiresAt: 1 } },
      freeze: async () => ({ ok: true, value: { frozen: true } }),
    } as unknown as GitProxy;
    const model = {
      mint: async () => ({ ok: true, value: { token: "test-token-model", expiresAt: 1 } }),
      renew: async () => answers.model ?? { ok: true, value: undefined },
      revoke: async () => {},
    } as unknown as NonNullable<LeaseAccess["model"]>;
    const leased = serveWorkersAccess({
      plan,
      store,
      gitProxy: git,
      gitCredential: async () => ({ ok: true, value: { token: "test-token-forge", expiresAt: 1 } }),
      model,
    });
    return { plan, leased, store, revocations };
  }

  it("is noted when its enforcer says it's gone, and not for a transport error", async () => {
    const gone = access({ git: notFound, plane: notFound, model: notFound });
    await gone.leased.git?.proxy.extend?.("gs:l1", 5);
    await gone.leased.dataPlane?.renewGrant("dp:l1", 5);
    expect([...(gone.plan.lost ?? [])]).toEqual(["gs:l1", "dp:l1"]);
    const token = access({
      model: { ok: false, error: { code: "model_token", message: "lapsed" } },
    });
    await token.leased.model?.renew?.("mt:l1", 5);
    expect([...(token.plan.lost ?? [])]).toEqual(["mt:l1"]);
    // A revocation ends the note: the access is gone on purpose.
    await gone.leased.git?.proxy.close("gs:l1");
    await gone.leased.dataPlane?.revokeGrant("dp:l1");
    expect([...(gone.plan.lost ?? [])]).toEqual([]);
    const down = access({ git: unreachable, plane: unreachable });
    await down.leased.git?.proxy.extend?.("gs:l1", 5);
    await down.leased.dataPlane?.renewGrant("dp:l1", 5);
    expect([...(down.plan.lost ?? [])]).toEqual([]);
  });

  it("passes the persisted lease cap even if this process never installed its grant", async () => {
    const { leased, store, revocations } = access({});
    const leaseId = "r_1:implement:1:g1e1";
    const cap = Date.now() + 24 * 60 * 60 * 1000;
    await leaseRecords(store).granted({
      leaseId,
      fence: { stream: "r_1", holder: "worker-a", epoch: 1, generation: 1 },
      worker: "worker-a",
      runId: "r_1",
      stage: { id: "implement", attempt: 1, iteration: 0 },
      cap,
      dataPlane: { grantId: `dp:${leaseId}` },
    } as unknown as AccessRecord);
    await leased.dataPlane?.revokeGrant(`dp:${leaseId}`);
    expect(revocations).toEqual([[`dp:${leaseId}`, cap]]);
  });

  it("hands the lease back and tells the worker plainly, once", async () => {
    const store = memoryStore();
    const leaseId = "r_1:implement:1:g1e1";
    await leaseRecords(store).granted({
      leaseId,
      fence: { stream: "r_1", holder: "worker-a", epoch: 1, generation: 1 },
      worker: "worker-a",
      claimId: "c1",
      runId: "r_1",
      stage: { id: "implement", attempt: 1, iteration: 0 },
      pool: "workers",
      git: { sessionId: `gs:${leaseId}`, frozen: false },
      dataPlane: { grantId: `dp:${leaseId}` },
      model: { id: `mt:${leaseId}` },
    } as unknown as AccessRecord);
    const released: string[] = [];
    const service = {
      renew: async () => ({ ok: true, value: { leaseId, expiresAt: 1, ttlMs: 1000 } }),
      release: async (_w: string, fence: { stream: string }) => {
        released.push(fence.stream);
        return { ok: true, value: { leaseId } };
      },
    } as unknown as Parameters<typeof surfaceLostAccess>[0];
    const lost = new Set<string>();
    const fence = { stream: "r_1", holder: "worker-a", epoch: 1, generation: 1 };
    const surfaced = surfaceLostAccess(service, store, lost);
    // Nothing gone: the renewal as the dispatcher answered it.
    expect(await surfaced.renew("worker-a", fence)).toMatchObject({ ok: true });
    lost.add(`dp:${leaseId}`);
    expect(await surfaced.renew("worker-a", fence)).toMatchObject({
      ok: false,
      error: {
        code: "stale_fence",
        reason: "released",
        message: expect.stringContaining("its data-plane grant is gone"),
      },
    });
    expect(released).toEqual(["r_1"]);
    expect(lost.size).toBe(0);
  });

  it("returns a retryable refusal when the model proxy could not persist a token's renewal", async () => {
    const answers: { model?: object } = {
      model: {
        ok: false,
        error: { code: "model_token_persistence", message: "cannot write model-leases.json" },
      },
    };
    const { plan, leased } = access(answers);
    const leaseId = "r_1:implement:1:g1e1";
    const fence = { stream: "r_1", holder: "worker-a", epoch: 1, generation: 1 };
    const service = {
      async renew() {
        await leased.model?.renew?.(`mt:${leaseId}`, 5);
        return { ok: true, value: { leaseId, expiresAt: 4, ttlMs: 1000 } };
      },
    } as unknown as Parameters<typeof surfaceLostAccess>[0];
    const surfaced = surfaceLostAccess(service, memoryStore(), plan.lost ?? new Set());
    expect(await surfaced.renew("worker-a", fence)).toMatchObject({
      ok: false,
      error: { code: "unavailable", message: expect.stringContaining("cannot write model-leases") },
    });
    // Not a lost token: the next renewal, once the write works, goes through.
    expect([...(plan.lost ?? [])]).toEqual([]);
    delete answers.model;
    expect(await surfaced.renew("worker-a", fence)).toMatchObject({ ok: true });
  });

  it("returns a retryable refusal when the Git keeper could not persist an extension", async () => {
    const answers: { git?: object } = {
      git: { ok: false, error: { code: "git_proxy_persistence", message: "cannot keep expiry" } },
    };
    const { plan, leased } = access(answers);
    const leaseId = "r_1:implement:1:g1e1";
    const fence = { stream: "r_1", holder: "worker-a", epoch: 1, generation: 1 };
    const service = {
      async renew() {
        await leased.git?.proxy.extend?.(`gs:${leaseId}`, 5);
        // The dispatcher reports the lease update even when an access adapter failed.
        return { ok: true, value: { leaseId, expiresAt: 4, ttlMs: 1000 } };
      },
    } as unknown as Parameters<typeof surfaceLostAccess>[0];
    const surfaced = surfaceLostAccess(service, memoryStore(), plan.lost ?? new Set());
    expect(await surfaced.renew("worker-a", fence)).toMatchObject({
      ok: false,
      error: { code: "unavailable", message: expect.stringContaining("cannot keep expiry") },
    });
    delete answers.git;
    expect(await surfaced.renew("worker-a", fence)).toMatchObject({ ok: true });
  });
});

/** The pieces `factory up --agents` is built from, each on its own. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MODEL_PROXY_PLACEHOLDER_KEY } from "@agentrail/harness";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import type { AgentStageRequest, RunView } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startUp, type UpRuntime } from "../src/up.ts";
import { agentLoader, workerId } from "../src/up-agents.ts";
import { parseUpArgs } from "../src/up-args.ts";
import { laneExecutor } from "../src/up-executor.ts";
import { startModelProxy } from "../src/up-model-proxy.ts";
import { createReviewBridge, pullRequestOf } from "../src/up-reviews.ts";
import {
  type AgentSandboxes,
  agentSandboxes,
  DOCKER_REFUSAL,
  keySwapForwarder,
  LOCAL_REFUSAL,
  poolRefusal,
} from "../src/up-sandboxes.ts";
import { otlpEndpoint, runTelemetry } from "../src/up-telemetry.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sf-p1-32-parts-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("factory up --agents: arguments", () => {
  it("parses --agents, --owner and the development sandbox flag", () => {
    expect(
      parseUpArgs([
        "--agents",
        "--owner",
        "octo-cat",
        "--dev-unsafe-local-sandbox",
        "--repo",
        "a/b",
      ]),
    ).toMatchObject({
      ok: true,
      args: { agents: true, owner: "octo-cat", devUnsafeLocalSandbox: true, repos: ["a/b"] },
    });
    expect(parseUpArgs(["--agents", "--verify"])).toMatchObject({
      ok: true,
      args: { agents: true, verify: true },
    });
    for (const bad of [
      ["--dev-unsafe-local-sandbox"],
      ["--agents", "--demo"],
      ["--agents=yes"],
      ["--owner"],
      ["--owner", "not a login"],
      ["--app", "x"],
    ])
      expect(parseUpArgs(bad), bad.join(" ")).toMatchObject({ ok: false });
  });

  it("names a worker id that is a valid node id", () => {
    expect(workerId()).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/);
    expect(workerId()).not.toBe(workerId());
  });
});

describe("model proxy and run tokens", () => {
  it("issues one token per run, revokes it when the run ends, and refuses a new one after", async () => {
    const proxy = await startModelProxy({ env: { ANTHROPIC_API_KEY: "test-token-real-key" } });
    try {
      expect(proxy.providers).toEqual(["anthropic"]);
      const first = await proxy.tokens.tokenFor("r_one", { max_cost_usd: 5 });
      expect(first).toMatch(/^sfrun_[a-f0-9]{64}$/);
      expect(await proxy.tokens.tokenFor("r_one", { max_cost_usd: 5 })).toBe(first);
      await proxy.tokens.tokenFor("r_two", {});
      expect(proxy.tokens.live().sort()).toEqual(["r_one", "r_two"]);
      expect(proxy.tokens.revokeEnded(new Set(["r_two"]))).toEqual(["r_one"]);
      expect(proxy.registry.summary("r_one")?.revoked).toBe(true);
      expect(proxy.registry.summary("r_two")?.revoked).toBe(false);
      await expect(proxy.tokens.tokenFor("r_one", {})).rejects.toThrow(/ended/);
      expect((await proxy.registry.lookup(first)).ok).toBe(false);
    } finally {
      await proxy.close();
    }
  });

  it("sets a dollar cap only when a price table covers the models", async () => {
    const issue = vi.fn();
    for (const prices of [
      undefined,
      { "claude-*": { inputUsdPerMTok: 3, outputUsdPerMTok: 15 } },
    ]) {
      const proxy = await startModelProxy({ env: {}, ...(prices ? { prices } : {}) });
      const original = proxy.registry.issue.bind(proxy.registry);
      proxy.registry.issue = (grant) => {
        issue(grant.budget);
        return original(grant);
      };
      await proxy.tokens.tokenFor("r_x", { max_cost_usd: 7 });
      await proxy.close();
    }
    expect(issue.mock.calls.map(([b]) => b)).toEqual([
      { maxTokens: 50_000_000 },
      { maxTokens: 50_000_000, maxUsd: 7 },
    ]);
  });

  it("the lane swaps the placeholder for the run token; the proxy swaps that for the real key", async () => {
    const seen: { key: string | null; auth: string | null; path: string }[] = [];
    const upstream = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({
        key: headers.get("x-api-key"),
        auth: headers.get("authorization"),
        path: new URL(String(input)).pathname,
      });
      return Response.json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [{ type: "text", text: "hi" }],
        usage: { input_tokens: 3, output_tokens: 1 },
      });
    });
    const proxy = await startModelProxy({
      env: { ANTHROPIC_API_KEY: "test-token-real-key" },
      fetch: upstream as unknown as typeof fetch,
    });
    const token = await proxy.tokens.tokenFor("r_lane", {});
    const lane = await keySwapForwarder(proxy.url, token);
    try {
      const send = (key: string) =>
        fetch(`${lane.url}/anthropic/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": key },
          body: JSON.stringify({
            model: "claude-sonnet-5-5",
            max_tokens: 16,
            messages: [{ role: "user", content: "hi" }],
          }),
        });
      const ok = await send(MODEL_PROXY_PLACEHOLDER_KEY);
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { id: string }).id).toBe("msg_1");
      expect(seen).toEqual([{ key: "test-token-real-key", auth: null, path: "/v1/messages" }]);
      // A box holding any other key is refused before anything reaches the proxy.
      const foreign = await send("test-token-sk-ant-leaked");
      expect(foreign.status).toBe(401);
      expect(seen).toHaveLength(1);
      expect(proxy.registry.summary("r_lane")?.requests).toBe(1);
      // After the run ends, the lane's token stops working.
      proxy.tokens.revokeEnded(new Set());
      expect((await send(MODEL_PROXY_PLACEHOLDER_KEY)).status).toBe(401);
    } finally {
      await lane.close();
      await proxy.close();
    }
  });
});

describe("agent sandboxes: the egress seam", () => {
  const docker = { providers: [{ type: "docker", isolation: "container" as const }] };
  const local = { providers: [{ type: "local", isolation: "direct" as const }] };

  it("refuses Docker without an egress gateway, and local without the development flag", () => {
    const plain = agentSandboxes({ devLocal: false });
    expect(plain.types).toEqual(["ssh"]);
    expect(poolRefusal("box", docker, plain, { devLocal: false })).toBe(
      `pool box ${DOCKER_REFUSAL}`,
    );
    expect(poolRefusal("dev", local, plain, { devLocal: false })).toBe(`pool dev ${LOCAL_REFUSAL}`);
    const dev = agentSandboxes({ devLocal: true });
    expect(dev.types).toEqual(["ssh", "local"]);
    expect(poolRefusal("dev", local, dev, { devLocal: true })).toBeUndefined();
    expect(poolRefusal("box", docker, dev, { devLocal: true })).toMatch(/egress gateway/);
  });

  it("refuses an SSH pool without an egress attestation even with local development enabled", async () => {
    const dev = agentSandboxes({ devLocal: true });
    const pool = {
      name: "remote",
      spec: {
        providers: [{ type: "ssh", isolation: "vm" as const }, ...local.providers],
      },
    };
    expect(poolRefusal(pool.name, pool.spec, dev, { devLocal: true })).toMatch(
      /tunnels-only.*ADR-0012/,
    );
    const outcome = await dev.open(
      {
        runId: "r_ssh",
        stage: { id: "implement", attempt: 1 },
        pool,
        runToken: "test-token-run",
        modelProxyUrl: "http://127.0.0.1:7000",
      },
      new AbortController().signal,
    );
    expect(outcome).toMatchObject({ ok: false, error: { code: "ssh_pool_unsupported" } });
  });

  it("refuses runner egress outside the two SSH proxy destinations", async () => {
    const sandboxes = agentSandboxes({ devLocal: false });
    const outcome = await sandboxes.open(
      {
        runId: "r_ssh",
        stage: { id: "implement", attempt: 1 },
        pool: {
          name: "remote",
          spec: {
            providers: [
              {
                type: "ssh",
                isolation: "vm",
                config: {
                  egress: "tunnels-only",
                  host: "vm.example.test",
                  user: "sandbox",
                  identityFile: "/fixture/id",
                  knownHostsFile: "/fixture/known_hosts",
                },
              },
            ],
          },
        },
        runToken: "test-token-run",
        modelProxyUrl: "http://127.0.0.1:7000",
      },
      new AbortController().signal,
    );
    if (!outcome.ok) throw new Error(outcome.error.message);
    const lane = outcome.value;
    try {
      const entry = lane.sandboxes.ssh;
      if (!entry || !lane.egress) throw new Error("Expected an SSH lane");
      const egress = lane.egress({
        allow: [new URL(lane.modelProxyUrl).host, "127.0.0.1:7001", "example.test"],
        capabilities: entry.provider.capabilities(),
        providerType: "ssh",
        isolation: "vm",
      });
      expect(egress).toMatchObject({ ok: false, error: { code: "egress_unsupported" } });
    } finally {
      await lane.close();
    }
  });

  it("hands Docker pools to an installed gateway, with the run's token", async () => {
    const opened: unknown[] = [];
    const gateway: AgentSandboxes = {
      types: ["docker"],
      async open(context) {
        opened.push(context);
        return {
          ok: true,
          value: { sandboxes: {}, modelProxyUrl: "http://10.0.0.2:8080", close: async () => {} },
        };
      },
    };
    const sandboxes = agentSandboxes({ devLocal: false, gateway });
    expect(poolRefusal("box", docker, sandboxes, { devLocal: false })).toBeUndefined();
    const lane = await sandboxes.open(
      {
        runId: "r_1",
        stage: { id: "implement", attempt: 1 },
        pool: { name: "box", spec: docker },
        runToken: "sfrun_test",
        modelProxyUrl: "http://127.0.0.1:1",
      },
      new AbortController().signal,
    );
    expect(lane).toMatchObject({ ok: true, value: { modelProxyUrl: "http://10.0.0.2:8080" } });
    expect(opened).toMatchObject([{ runId: "r_1", runToken: "sfrun_test" }]);
    const refused = await sandboxes.open(
      {
        runId: "r_1",
        stage: { id: "implement", attempt: 1 },
        pool: { name: "dev", spec: local },
        runToken: "sfrun_test",
        modelProxyUrl: "http://127.0.0.1:1",
      },
      new AbortController().signal,
    );
    expect(refused).toMatchObject({ ok: false, error: { code: "no_sandbox_provider" } });
  });
});

describe("laneExecutor", () => {
  const request = {
    runId: "r_lane",
    stage: { id: "triage", attempt: 1 },
    pool: { name: "dev", spec: { providers: [{ type: "local", isolation: "direct" }] } },
  } as unknown as AgentStageRequest;
  const hooks = {
    signal: new AbortController().signal,
    heartbeat: async () => true,
    heartbeatMs: 1000,
  };

  it("reports a refused lane or a missing token as a failure that isn't retried", async () => {
    const tokens = {
      tokenFor: vi.fn(async () => "sfrun_x"),
      revokeEnded: () => [],
      live: () => [],
      revokeAll: () => {},
    };
    const refusing: AgentSandboxes = {
      types: [],
      open: async () => ({ ok: false, error: { code: "no_sandbox_provider", message: "nope" } }),
    };
    const executor = laneExecutor({
      sandboxes: refusing,
      tokens,
      modelProxyUrl: "http://127.0.0.1:1",
      runLimits: async () => ({ max_cost_usd: 3 }),
      deps: {} as never,
    });
    expect(await executor.run(request, hooks)).toMatchObject({
      kind: "failed",
      retryable: false,
      error: { code: "no_sandbox_provider" },
    });
    expect(tokens.tokenFor).toHaveBeenCalledWith("r_lane", { max_cost_usd: 3 });
    tokens.tokenFor.mockRejectedValueOnce(new Error("run r_lane has ended"));
    expect(await executor.run(request, hooks)).toMatchObject({
      kind: "failed",
      error: { code: "model_proxy_token" },
    });
  });

  it("always closes the lane, also when the attempt fails", async () => {
    const closed = vi.fn(async () => {});
    const sandboxes: AgentSandboxes = {
      types: ["local"],
      open: async () => ({
        ok: true,
        value: { sandboxes: {}, modelProxyUrl: "http://127.0.0.1:2", close: closed },
      }),
    };
    const executor = laneExecutor({
      sandboxes,
      tokens: {
        tokenFor: async () => "sfrun_x",
        revokeEnded: () => [],
        live: () => [],
        revokeAll: () => {},
      },
      modelProxyUrl: "http://127.0.0.1:1",
      runLimits: async () => ({}),
      deps: {} as never,
      harnesses: () => ({}),
    });
    // No sandbox provider for the pool: the executor fails, and the lane is still closed.
    const outcome = await executor.run(
      {
        ...request,
        repo: { slug: "a/b", cloneUrl: "", baseRef: "main", baseSha: "a".repeat(40) },
        outputs: [],
        agent: { meta: { name: "triage" } },
        permissions: "read_only",
        runner: { name: "r", spec: {} },
        limits: {},
      } as unknown as AgentStageRequest,
      hooks,
    );
    expect(outcome.kind).toBe("failed");
    expect(closed).toHaveBeenCalledTimes(1);
  });
});

describe("GitHub reviews into approvals", () => {
  const head = "c".repeat(40);
  const change = {
    name: "change",
    type: "git/change",
    hash: `sha256:${"9".repeat(64)}`,
    git: {
      repo: "acme/widget",
      commit: head,
      branch: "factory/r_1/implement",
      baseRef: "main",
      baseCommit: "b".repeat(40),
    },
  };
  const view = {
    runId: "r_1",
    current: { kind: "approval", stage: { id: "review", attempt: 1 }, approvalId: "ap_1" },
    approvals: {
      ap_1: {
        approvalId: "ap_1",
        status: "open",
        bindsTo: [{ name: "change", hash: change.hash }],
      },
    },
    artifacts: { change },
    versions: [change],
    effects: {
      k: {
        effect: "github.open_pull_request",
        status: "succeeded",
        result: { number: 8, url: "https://github.example/acme/widget/pull/8", headSha: head },
      },
    },
  } as unknown as RunView;
  const reviews = [
    {
      id: 1,
      user: { login: "reviewer", type: "User" },
      state: "APPROVED",
      commit_id: "d".repeat(40),
    },
    { id: 2, user: { login: "helper[bot]", type: "Bot" }, state: "APPROVED", commit_id: head },
    { id: 3, user: { login: "someone" }, state: "COMMENTED", commit_id: head },
    {
      id: 4,
      user: { login: "reviewer", type: "User" },
      state: "APPROVED",
      commit_id: head,
      body: "LGTM",
    },
  ];

  it("finds the PR from the run's effects", () => {
    expect(pullRequestOf(view)).toEqual({
      number: 8,
      url: "https://github.example/acme/widget/pull/8",
    });
  });

  it("acts on the approval for a person's review of the bound head, once, with the github_review channel", async () => {
    const calls: unknown[][] = [];
    const warnings: string[] = [];
    let etag: string | null | undefined;
    const bridge = createReviewBridge({
      get: async (_path, tag) => {
        etag = tag;
        return tag === '"v1"'
          ? new Response(null, { status: 304 })
          : Response.json(reviews, { headers: { etag: '"v1"' } });
      },
      runs: { active: async () => ["r_1"], view: async () => view },
      coordinator: {
        act: async (...args: unknown[]) => {
          calls.push(args);
          return { ok: true, value: undefined };
        },
      },
      onWarning: (m) => warnings.push(m),
    });
    expect(await bridge.poll()).toBe(1);
    expect(calls).toEqual([
      [
        "r_1",
        {
          kind: "decide",
          approvalId: "ap_1",
          decision: "approve",
          bindsTo: [{ name: "change", hash: change.hash }],
          comment: "LGTM",
        },
        { kind: "user", id: "reviewer" },
        "github-review:acme/widget#8:4",
        { channel: "github_review" },
      ],
    ]);
    // Seen reviews aren't sent again, and a quiet PR costs a 304.
    expect(await bridge.poll()).toBe(0);
    expect(etag).toBe('"v1"');
    expect(calls).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it("reports a refused decision once, and retries a transient failure", async () => {
    const warnings: string[] = [];
    const act = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: { code: "act_failed", message: "busy" } })
      .mockResolvedValue({
        ok: false,
        error: { code: "not_eligible", message: "not an approver" },
      });
    const bridge = createReviewBridge({
      get: async () => Response.json([reviews[3]]),
      runs: { active: async () => ["r_1"], view: async () => view },
      coordinator: { act },
      onWarning: (m) => warnings.push(m),
    });
    await bridge.poll();
    await bridge.poll();
    await bridge.poll();
    expect(act).toHaveBeenCalledTimes(2);
    expect(warnings).toEqual([expect.stringMatching(/review 4 by reviewer .* not an approver/)]);
  });
});

describe("telemetry", () => {
  it("exports a run's spans when it ends, only when an OTLP endpoint is set", async () => {
    expect(otlpEndpoint({})).toBeUndefined();
    expect(otlpEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318/" })).toBe(
      "http://127.0.0.1:4318/v1/traces",
    );
    const at = "2026-11-25T12:00:00.000Z";
    const events = [
      {
        id: "local:1",
        type: "run.created",
        typeVersion: 1,
        stream: "run:r_t",
        actor: { kind: "system", component: "intake" },
        occurredAt: at,
        payload: {
          runId: "r_t",
          workItemId: "w_t",
          template: { name: "dev.issue-to-pr", version: 1, digest: `sha256:${"1".repeat(64)}` },
          initiator: { kind: "user", id: "owner" },
        },
      },
      {
        id: "local:2",
        type: "run.status_changed",
        typeVersion: 1,
        stream: "run:r_t",
        actor: { kind: "system", component: "coordinator" },
        occurredAt: at,
        payload: { runId: "r_t", from: "queued", to: "canceled", reason: "cancel" },
      },
    ];
    const posted: string[] = [];
    const fetch = vi.fn(async (url: string, init?: { body?: string }) => {
      posted.push(`${url} ${init?.body?.includes("r_t") ? "has the run" : ""}`);
      return { ok: true, status: 200 };
    });
    const off = runTelemetry({
      env: {},
      runEvents: async () => events as never,
      version: "0",
      fetch: fetch as never,
    });
    await off.runsEnded(["r_t"]);
    expect(off.enabled).toBe(false);
    const on = runTelemetry({
      env: { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:4318/v1/traces" },
      runEvents: async () => events as never,
      version: "0",
      fetch: fetch as never,
    });
    await on.runsEnded(["r_t"]);
    await on.runsEnded(["r_t"]);
    await on.close();
    expect(posted).toEqual(["http://127.0.0.1:4318/v1/traces has the run"]);
  });
});

describe("factory up --agents: what it refuses before starting anything", () => {
  async function factory(files: Record<string, string>) {
    const root = join(dir, "repo");
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, ".factory", path)), { recursive: true });
      await writeFile(join(root, ".factory", path), text);
    }
    return root;
  }
  const yaml = (pools: string) => `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - { id: issues, type: github.issue_labeled, filter: { label: factory, repos: [acme/widget] }, workflow: dev.issue-to-pr }
  pools:
${pools}
  routing: [{ default: main }]
  defaults: { runner: default, harness: claude-code }
`;
  const runner =
    "apiVersion: factory/v1beta1\nkind: Runner\nmetadata: { name: default }\nspec: {}\n";
  const rt = (cwd: string): UpRuntime => ({
    serve: serveNode,
    openStore: (path) => openSqlite(sqliteOpen, path),
    cwd,
    out: () => {},
    err: () => {},
    stop: new Promise(() => {}),
  });
  const args = {
    port: 0,
    stateDir: "state",
    webDir: undefined,
    demo: false,
    agents: true,
  } as const;

  it("refuses Docker sandboxes until the egress gateway exists", async () => {
    const root = await factory({
      "factory.yaml": yaml("    main: { providers: [{ type: docker, isolation: container }] }"),
      "runners/default.yaml": runner,
    });
    const result = await startUp({ ...args }, rt(root));
    expect(result).toEqual({
      ok: false,
      message: expect.stringMatching(
        /no pool can run agents here:\n {2}pool main runs agents in Docker.*egress gateway/s,
      ),
    });
  });

  it("refuses the local provider without the development flag", async () => {
    const root = await factory({
      "factory.yaml": yaml("    main: { providers: [{ type: local, isolation: direct }] }"),
      "runners/default.yaml": runner,
    });
    const refused = await startUp({ ...args }, rt(root));
    expect(refused).toMatchObject({
      ok: false,
      message: expect.stringContaining("--dev-unsafe-local-sandbox"),
    });
  });

  it("refuses an unattested SSH pool at startup", async () => {
    const root = await factory({
      "factory.yaml": yaml("    main: { providers: [{ type: ssh, isolation: vm }] }"),
      "runners/default.yaml": runner,
    });
    const refused = await startUp(args, rt(root));
    expect(refused).toMatchObject({
      ok: false,
      message: expect.stringMatching(/no pool can run agents here:.*tunnels-only.*ADR-0012/s),
    });
  });

  it("needs a .factory/ directory and a configuration that compiles", async () => {
    expect(await startUp({ ...args }, rt(dir))).toMatchObject({
      ok: false,
      message: expect.stringMatching(/needs a \.factory\/ directory/),
    });
    const root = await factory({ "factory.yaml": "apiVersion: factory/v1beta1\nkind: Factory\n" });
    expect(await startUp({ ...args }, rt(root))).toMatchObject({
      ok: false,
      message: expect.stringMatching(/doesn't compile/),
    });
  });

  it("loads agents from .factory/agents/, else the defaults the factory ships", async () => {
    const root = await factory({
      "agents/plan.md":
        "---\nname: plan\ndescription: Our own planner.\npermissions: read_only\n---\n\nPlan it.\n",
    });
    const load = agentLoader(join(root, ".factory"));
    const own = await load("plan");
    expect(own.ok && own.value.meta.description).toBe("Our own planner.");
    const shipped = await load("triage");
    expect(shipped.ok && shipped.value.meta.name).toBe("triage");
    expect((await load("reviewer")).ok).toBe(false);
  });
});

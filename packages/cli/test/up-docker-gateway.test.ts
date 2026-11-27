import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { modelBindingName } from "@agentrail/agent-stage";
import { createLocalProvider } from "@agentrail/sandbox/local";
import { describe, expect, it } from "vitest";
import { modelBaseUrl } from "../../agent-stage/src/executor.ts";
import { gatewayRoutes, type ResolveSandboxSecret } from "../../sandbox/src/gateway.ts";
import {
  DOCKER_NOT_RUNNING,
  dockerGatewaySandboxes,
  gatewayBuild,
} from "../src/up-docker-gateway.ts";

const context = (runId: string, runToken: string) => ({
  runId,
  stage: { id: "implement", attempt: 1 },
  pool: {
    name: "docker",
    spec: { providers: [{ type: "docker", isolation: "container" as const }] },
  },
  runToken,
  modelProxyUrl: "http://127.0.0.1:7360",
});

function setup(hasImage = true, dockerUp = true) {
  let resolve: ResolveSandboxSecret | undefined;
  const sandboxes = dockerGatewaySandboxes({
    hasImage: () => hasImage,
    dockerUp: () => dockerUp,
    provider: (r) => {
      resolve = r;
      return createLocalProvider();
    },
  });
  return {
    sandboxes,
    resolve: Object.assign(async (b: Parameters<ResolveSandboxSecret>[0]) => resolve?.(b), {
      relayModel: (b: Parameters<ResolveSandboxSecret>[0]) => resolve?.relayModel?.(b) ?? false,
    }),
  };
}

describe("factory up --agents on Docker: the egress gateway", () => {
  it("accepts loopback and refuses a Linux bridge Git destination for Unix workers", async () => {
    const model = "127.0.0.1:7360";
    const git = "127.0.0.1:7400";
    const bridge = "172.17.0.1:7400";
    const config = (gitHost: string) =>
      gatewayRoutes(
        {
          ttlMs: 10_000,
          network: { mode: "allowlist", allow: [gitHost, model] },
          secretBindings: [{ name: modelBindingName("r_1"), host: model }],
        },
        async () => "test-token-model",
      );
    await expect(config(bridge)).rejects.toThrow("Invalid Docker egress destination");
    await expect(config(git)).resolves.toEqual({
      routes: [
        { host: git, port: 7400 },
        { host: model, port: 7360, token: "test-token-model" },
      ],
    });
  });

  it("preserves the model relay base path and scopes the shared port's credentials", async () => {
    const { sandboxes, resolve } = setup();
    const host = "127.0.0.1:7360";
    const lane = await sandboxes.open(
      { ...context("r_1", "test-token-model"), modelProxyUrl: `http://${host}/model/` },
      new AbortController().signal,
    );
    if (!lane.ok) throw new Error(lane.error.message);
    try {
      const base = lane.value.sandboxes.docker?.modelProxyUrl;
      expect(base).toBe(`http://${host}/model`);
      expect(modelBaseUrl("codex", lane.value.modelProxyUrl)).toBe(
        `http://${host}/model/openai/v1`,
      );
      expect(modelBaseUrl("claude-code", lane.value.modelProxyUrl)).toBe(
        `http://${host}/model/anthropic`,
      );
      const config = await gatewayRoutes(
        {
          ttlMs: 10_000,
          network: { mode: "allowlist", allow: [host] },
          secretBindings: [{ name: modelBindingName("r_1"), host }],
        },
        resolve,
      );
      expect(config.routes).toEqual([{ host, port: 7360, token: "test-token-model", relay: true }]);
    } finally {
      await lane.value.close();
    }
  });

  it("hands a run's token to the gateway only for that run and the model proxy's authority", async () => {
    const { sandboxes, resolve } = setup();
    const signal = new AbortController().signal;
    const lane = await sandboxes.open(context("r_1", "sfrun_test-one"), signal);
    if (!lane.ok) throw new Error(lane.error.message);
    expect(lane.value.modelProxyUrl).toBe("http://127.0.0.1:7360");
    expect(lane.value.sandboxes.docker).toMatchObject({ reach: "loopback" });
    expect(await resolve({ name: modelBindingName("r_1"), host: "127.0.0.1:7360" })).toBe(
      "sfrun_test-one",
    );
    // Another run's name, another authority (the git proxy), or an unknown name: nothing.
    expect(
      await resolve({ name: modelBindingName("r_2"), host: "127.0.0.1:7360" }),
    ).toBeUndefined();
    expect(
      await resolve({ name: modelBindingName("r_1"), host: "127.0.0.1:7400" }),
    ).toBeUndefined();
    expect(await resolve({ name: "anything", host: "127.0.0.1:7360" })).toBeUndefined();
    await lane.value.close();
    await lane.value.close();
    expect(
      await resolve({ name: modelBindingName("r_1"), host: "127.0.0.1:7360" }),
    ).toBeUndefined();
  });

  it("keeps the token while another lane of the same run is open", async () => {
    const { sandboxes, resolve } = setup();
    const signal = new AbortController().signal;
    const a = await sandboxes.open(context("r_1", "sfrun_test-one"), signal);
    const b = await sandboxes.open(context("r_1", "sfrun_test-one"), signal);
    if (!a.ok || !b.ok) throw new Error("open failed");
    await a.value.close();
    expect(await resolve({ name: modelBindingName("r_1"), host: "127.0.0.1:7360" })).toBe(
      "sfrun_test-one",
    );
    await b.value.close();
    expect(
      await resolve({ name: modelBindingName("r_1"), host: "127.0.0.1:7360" }),
    ).toBeUndefined();
  });

  it("refuses with the build command when the gateway image isn't built", async () => {
    const { sandboxes } = setup(false);
    const lane = await sandboxes.open(
      context("r_1", "sfrun_test-one"),
      new AbortController().signal,
    );
    expect(lane).toMatchObject({ ok: false, error: { code: "gateway_missing" } });
    if (!lane.ok) expect(lane.error.message).toContain(gatewayBuild().command);
  });

  it("says Docker isn't running instead of calling the image missing", async () => {
    const { sandboxes } = setup(false, false);
    const lane = await sandboxes.open(
      context("r_1", "sfrun_test-one"),
      new AbortController().signal,
    );
    expect(lane).toMatchObject({
      ok: false,
      error: { code: "docker_unavailable", message: DOCKER_NOT_RUNNING },
    });
  });

  it("reports Docker and the gateway image at startup", () => {
    expect(setup(true, true).sandboxes.preflight?.()).toEqual([]);
    expect(setup(true, false).sandboxes.preflight?.()).toEqual([DOCKER_NOT_RUNNING]);
    const missing = setup(false, true).sandboxes.preflight?.() ?? [];
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain(gatewayBuild().command);
  });
});

it("uses the shipped gateway context and reports its build command", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sf-p1-39-gateway-")));
  try {
    const executablePath = join(root, "bin", "factory");
    mkdirSync(join(root, "bin"));
    writeFileSync(executablePath, "");
    const installed = join(root, "share/factory/gateway");
    const checkout = gatewayBuild({ executablePath: null });
    expect(checkout).toEqual({
      context: resolve(import.meta.dirname, "../../../go/factory-net"),
      command: expect.stringContaining(
        resolve(import.meta.dirname, "../../../go/factory-net/Dockerfile.gateway"),
      ),
    });
    const command = `docker build -t agentrail-egress-gateway:local ${installed}`;
    expect(gatewayBuild({ executablePath })).toEqual({ context: installed, command });
    const sandboxes = dockerGatewaySandboxes({
      executablePath,
      hasImage: () => false,
      dockerUp: () => true,
    });
    const lane = await sandboxes.open(
      context("r_1", "sfrun_test-one"),
      new AbortController().signal,
    );
    expect(lane).toMatchObject({
      ok: false,
      error: {
        code: "gateway_missing",
        message: expect.stringContaining(command),
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("passes absolute gateway paths to the shell from an unrelated directory", () => {
  const checkoutRoot = "/tmp/operator's checkout";
  const build = gatewayBuild({ executablePath: null, checkoutRoot });
  const args = execFileSync("sh", ["-c", `docker() { printf '%s\\n' "$@"; }; ${build.command}`], {
    cwd: tmpdir(),
    encoding: "utf8",
  })
    .trimEnd()
    .split("\n");
  expect(args).toEqual([
    "build",
    "-f",
    join(checkoutRoot, "go/factory-net/Dockerfile.gateway"),
    "-t",
    "agentrail-egress-gateway:local",
    join(checkoutRoot, "go/factory-net"),
  ]);
});

/**
 * A coordinator process for the cross-process tests: `factory up --agents --serve-workers` as
 * `up()` runs it, with the test's GitHub, git proxy and model provider (support.ts). It prints
 * `up`'s own ready line and log, and stops on SIGTERM as the binary does. A SIGKILL is a crash.
 *
 * argv[2]: a JSON file with the harness's addresses and the lease timing.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { openSqlite } from "@agentrail/store";
import { importSigningKey } from "../../../broker/src/index.ts";
import { up } from "../../src/up.ts";
import { superviseGitProxy } from "../../src/up-git-proxy.ts";
import { memorySecretStore } from "../../src/up-secrets.ts";
import { type RecoveryOptions, recoveryRuntime } from "../exit-recovery/checkpoints.ts";
import { fakeMcpAuthorization, fakeMcpGateway } from "../wave3/support.ts";
import { gitRpcClient } from "./git-rpc.ts";

const config = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as {
  checkout: string;
  stateDir: string;
  forgeUrl: string;
  gitSocket: string;
  bare: string;
  modelUpstream: string;
  owner: string;
  bot: string;
  ttlMs: number;
  heartbeatMs: number;
  monotonicScale?: number;
  effectVisibilityMs?: number;
  /** More of `factory up`'s options (the HTTPS listener's). */
  extra?: Record<string, unknown>;
  /**
   * `kept`: factory-net's git proxy, kept for the state directory, before the forge over HTTP.
   * `node`: the one in factory-net's node (on the tailnet, `--tailnet-socket`), before it too.
   */
  gitProxy?: "fake" | "kept" | "node";
  factoryNet?: string;
  forgeHttp?: string;
  /** Wave 3's integrations, faked here (support.ts's `CoordinatorOptions.wave3`). */
  wave3?: { secrets: Record<string, string>; slackApi: string };
  recovery?: RecoveryOptions;
};

// Gone with the test that started it.
const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent) process.exit(1);
}, 500).unref();

const sqlite = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;
const serve = process.versions.bun
  ? (await import("@agentrail/server/serve-bun")).serveBun
  : (await import("@agentrail/server/serve-node")).serveNode;

const stop = new Promise<string>((resolve) => process.once("SIGTERM", () => resolve("SIGTERM")));
// The production git proxy, supervised as `factory up --serve-workers` keeps it (`keepFor`).
const kept =
  config.gitProxy === "kept"
    ? await superviseGitProxy({
        binary: config.factoryNet as string,
        keepFor: config.stateDir,
        keepaliveMs: 5000,
        onLog: (line) => process.stderr.write(`${line}\n`),
      })
    : undefined;
if (kept && !kept.ok) throw new Error(kept.error.message);
const scale = config.monotonicScale ?? 1;
const startedAt = performance.now();

/**
 * Wave 3 (P2-39): the credential store in memory, Slack's Web API in the test process, the MCP
 * gateway and its authorization server here. The MCP client key is the test's, so the fake
 * authorization server knows it.
 */
async function wave3(w: NonNullable<typeof config.wave3>) {
  const secrets = memorySecretStore(w.secrets);
  const stored = w.secrets["mcp.client_key"];
  const authorization = stored
    ? await fakeMcpAuthorization({
        clientKey: await importSigningKey(
          JSON.parse(Buffer.from(stored, "base64url").toString("utf8")),
        ),
        actor: "bot:acme",
      })
    : undefined;
  return {
    secrets,
    mcpGateway: fakeMcpGateway().runtime,
    slackWebSocket: (url: string) => new WebSocket(url) as never,
    async transport(url: URL, init: RequestInit) {
      if (url.hostname === "slack.com")
        return fetch(`${w.slackApi}${url.pathname}${url.search}`, init);
      const answer = await authorization?.transport(url, init);
      if (answer) return answer;
      throw new Error(`unexpected outbound call to ${url.origin}`);
    },
  };
}
const integrations = config.wave3 ? await wave3(config.wave3) : {};
const recovery = config.recovery && recoveryRuntime(config.recovery);

process.exitCode = await up(
  {
    port: 0,
    stateDir: config.stateDir,
    webDir: undefined,
    demo: false,
    agents: true,
    serveWorkers: true,
    owner: config.owner,
    readyJson: true,
    ...config.extra,
  },
  {
    serve,
    async openStore(path) {
      const store = await openSqlite(sqlite, path);
      return recovery?.store(store) ?? store;
    },
    cwd: config.checkout,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    stop,
    ...(recovery?.now && { now: recovery.now }),
    agents: {
      connection: {
        host: "github.example",
        baseUrl: "https://api.github.example/",
        tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-forge" }) },
        fetch: (url, init) => fetch(`${config.forgeUrl}${url.pathname}${url.search}`, init),
      },
      bot: {
        login: config.bot,
        principal: { kind: "bot", id: config.bot, displayName: config.bot },
        git: { name: config.bot, email: "4242+acme-factory[bot]@users.noreply.github.com" },
      },
      env: {
        PATH: process.env.PATH,
        ANTHROPIC_API_KEY: "test-token-anthropic",
        ANTHROPIC_UPSTREAM_URL: config.modelUpstream,
      },
      ...(config.gitProxy === "node"
        ? {}
        : { gitProxy: kept?.ok ? kept.value.proxy : gitRpcClient(config.gitSocket) }),
      gitCredential: async () => ({
        ok: true,
        value: { token: "test-token-upstream", expiresAt: Date.now() + 3_600_000 },
      }),
      cloneUrl: () => config.forgeHttp ?? config.bare,
      // factory-net's git proxy reaches the repository where the forge serves it over HTTP (the
      // fake proxy serves the bare repository whatever the upstream says).
      ...(config.forgeHttp
        ? {
            resolveRepo: async () => ({
              ok: true as const,
              value: {
                cloneUrl: config.forgeHttp as string,
                baseRef: "main",
                baseSha: execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: config.bare })
                  .toString()
                  .trim(),
              },
            }),
          }
        : {}),
      intervalMs: 200,
      pollMs: 50,
      leaseTtlMs: config.ttlMs,
      heartbeatMs: config.heartbeatMs,
      // A lookup's redelivery waits two minutes on this clock (ADR-0018): faster here.
      coreMonotonic:
        recovery?.monotonic ?? (() => startedAt + (performance.now() - startedAt) * scale),
      // A delivery the coordinator lost track of is taken again after this (default 5 min).
      effectVisibilityMs: config.effectVisibilityMs ?? 3000,
      serveWorkers: { machineKey: () => "machine:test-coordinator" },
      ...integrations,
      ...recovery?.agents,
      ...(recovery?.now && { now: recovery.now }),
    },
  },
);
if (kept?.ok) await kept.value.close();
process.exit();

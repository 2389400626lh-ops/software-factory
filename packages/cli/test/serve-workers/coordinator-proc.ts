/**
 * A coordinator process for the cross-process tests: `factory up --agents --serve-workers` as
 * `up()` runs it, with the test's GitHub, git proxy and model provider (support.ts). It prints
 * `up`'s own ready line and log, and stops on SIGTERM as the binary does. A SIGKILL is a crash.
 *
 * argv[2]: a JSON file with the harness's addresses and the lease timing.
 */
import { readFileSync } from "node:fs";
import { openSqlite } from "@agentrail/store";
import { up } from "../../src/up.ts";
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
  /** More of `factory up`'s options (the HTTPS listener's). */
  extra?: Record<string, unknown>;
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
const scale = config.monotonicScale ?? 1;
const startedAt = performance.now();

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
    openStore: (path) => openSqlite(sqlite, path),
    cwd: config.checkout,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    stop,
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
      gitProxy: gitRpcClient(config.gitSocket),
      gitCredential: async () => ({
        ok: true,
        value: { token: "test-token-upstream", expiresAt: Date.now() + 3_600_000 },
      }),
      cloneUrl: () => config.bare,
      intervalMs: 200,
      pollMs: 50,
      leaseTtlMs: config.ttlMs,
      heartbeatMs: config.heartbeatMs,
      // A lookup's redelivery waits two minutes on this clock (ADR-0018): faster here.
      coreMonotonic: () => startedAt + (performance.now() - startedAt) * scale,
      // A delivery the coordinator lost track of is taken again after this (default 5 min).
      effectVisibilityMs: 3000,
      serveWorkers: { machineKey: () => "machine:test-coordinator" },
    },
  },
);
process.exit();

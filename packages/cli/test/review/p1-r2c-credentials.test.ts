import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appTokenProvider } from "@agentrail/github";
import { MODEL_PROXY_PLACEHOLDER_KEY } from "@agentrail/harness";
import { serveProxy } from "@agentrail/model-proxy";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import type { GitProxy } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { startUp } from "../../src/up.ts";
import { keySwapForwarder } from "../../src/up-sandboxes.ts";
import { agentForge } from "../agent-forge.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

describe("p1-r2c credential boundary and lifecycle checks", () => {
  it("[SYS-05] keySwapForwarder refuses requests that present no placeholder key instead of injecting the real sfrun_ token", async () => {
    const runToken = `sfrun_${"a".repeat(64)}`;
    let forwardedAuth: string | null = null;
    let forwardedKey: string | null = null;
    const upstream = await serveProxy(
      async (req) => {
        forwardedAuth = req.headers.get("authorization");
        forwardedKey = req.headers.get("x-api-key");
        return Response.json({ ok: true });
      },
      { port: 0, hostname: "127.0.0.1" },
    );
    const forwarder = await keySwapForwarder(upstream.url, runToken);
    try {
      // Unauthenticated request (no x-api-key and no Authorization header).
      const res = await fetch(`${forwarder.url}/anthropic/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-6" }),
      });
      expect(res.status).toBe(401);
      for (const headers of [
        { authorization: "Basic invalid" },
        { authorization: "Basic invalid", "x-api-key": MODEL_PROXY_PLACEHOLDER_KEY },
        { authorization: "Bearer test-token-wrong", "x-api-key": MODEL_PROXY_PLACEHOLDER_KEY },
      ]) {
        const refused = await fetch(forwarder.url, {
          headers: new Headers(Object.entries(headers)),
        });
        expect(refused.status).toBe(401);
      }
      expect(forwardedKey).toBeNull();
      expect(forwardedAuth).toBeNull();
    } finally {
      await forwarder.close();
      await upstream.close();
    }
  });

  it("[SYS-06] git credential callback reports the cached installation token's real expiry instead of hardcoding +30 minutes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-p1-r2c-cred-"));
    const slug = "acme/widget";
    const bot = "acme-factory[bot]";
    const nowMs = Date.parse("2026-11-25T10:00:00.000Z");
    const tokenExpiresAt = nowMs + 120_000; // 2 minutes left (still valid under 60 s refresh margin)
    const forge = await agentForge({
      dir,
      slug,
      bot,
      files: { "README.md": "# widget\n" },
    });
    const checkout = join(dir, "checkout");
    const factoryYaml = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - id: issues
        type: github.issue_labeled
        filter: { label: factory, repos: [${slug}] }
        workflow: acme.min
  pools:
    dev: { providers: [{ type: local, isolation: direct }] }
  routing: [{ default: dev }]
  defaults: { runner: default, harness: claude-code }
`;
    const runnerYaml = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  verify_commands: { test: "true" }
`;
    const workflowYaml = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.min, version: 1 }
spec:
  artifacts: { change: { type: "git/change" } }
  stages:
    - { id: implement, kind: agent, agent: implementer, permissions: workspace_write, outputs: [change] }
`;
    for (const [path, text] of Object.entries({
      "factory.yaml": factoryYaml,
      "runners/default.yaml": runnerYaml,
      "workflows/min.yaml": workflowYaml,
      "agents/implementer.md": "---\nname: implementer\ndescription: test\n---\nImplement.\n",
    })) {
      await mkdir(dirname(join(checkout, ".factory", path)), { recursive: true });
      await writeFile(join(checkout, ".factory", path), text);
    }

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const tokenProvider = appTokenProvider({
      appId: 12345,
      installationId: 67890,
      privateKeyPem,
      baseUrl: "https://api.github.test",
      fetch: async () =>
        Response.json({
          token: "test-token-expiring-soon",
          expires_at: new Date(tokenExpiresAt).toISOString(),
        }),
      now: () => nowMs,
    });
    // Prime the cache once.
    const primed = await tokenProvider.getToken(new AbortController().signal);
    expect(primed.ok).toBe(true);

    const seen = Promise.withResolvers<number>();
    const recordingProxy: GitProxy = {
      async open(request) {
        const cred = await request.credential(new AbortController().signal);
        if (cred.ok) seen.resolve(cred.value.expiresAt);
        else seen.reject(new Error(cred.error.code));
        return { ok: false, error: { code: "stop_test", message: "captured expiry" } };
      },
      async close() {},
      async pushes() {
        return { ok: true, value: [] };
      },
    };

    const result = await startUp(
      {
        port: 0,
        stateDir: join(checkout, ".factory-local"),
        webDir: undefined,
        demo: false,
        agents: true,
        devUnsafeLocalSandbox: true,
        owner: "tester",
        repos: [slug],
      },
      {
        serve: serveNode,
        openStore: (path) => openSqlite(sqliteOpen, path),
        cwd: checkout,
        out: () => {},
        err: () => {},
        stop: new Promise(() => {}),
        agents: {
          connection: { ...forge.connection, tokenProvider },
          bot: {
            login: bot,
            principal: { kind: "bot", id: bot, displayName: bot },
            git: { name: bot, email: "4242+acme-factory[bot]@users.noreply.github.com" },
          },
          env: {
            PATH: process.env.PATH,
            LANG: "C.UTF-8",
            ANTHROPIC_API_KEY: "test-token-anthropic",
          },
          gitProxy: recordingProxy,
          cloneUrl: () => forge.bare,
          now: () => nowMs,
          intervalMs: 3_600_000,
          pollMs: 25,
        },
      },
    );
    if (!result.ok) throw new Error(`startUp failed: ${result.message}`);
    const started = result.started;
    try {
      const origin = `http://127.0.0.1:${started.port}`;
      const res = await fetch(`${origin}/api/v0/work-items`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ title: "Test expiry", repo: slug, workflow: "acme.min" }),
      });
      expect(res.status).toBe(202);
      // The review fixture used an obsolete openSession API. Read the real credential
      // callback that factory-net calls, including its epoch-millisecond expiration.
      const timeout = setTimeout(
        () => seen.reject(new Error("git credential callback did not run")),
        8_000,
      );
      try {
        expect(await seen.promise).toBe(tokenExpiresAt);
      } finally {
        clearTimeout(timeout);
      }
    } finally {
      await started.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

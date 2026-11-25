// @ts-nocheck: these P1-R2c tests are skipped and their test data doesn't match every type yet.
// The task that fixes their findings removes this line and the type errors when it un-skips them.
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { GitProxy } from "@agentrail/agent-stage";
import { appTokenProvider } from "@agentrail/github";
import { serveProxy } from "@agentrail/model-proxy";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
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
  it.skip("[SYS-05] keySwapForwarder refuses requests that present no placeholder key instead of injecting the real sfrun_ token", async () => {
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
      expect(forwardedKey).toBeNull();
      expect(forwardedAuth).toBeNull();
    } finally {
      await forwarder.close();
      await upstream.close();
    }
  });

  it.skip("[SYS-06] git credential callback reports the cached installation token's real expiry instead of hardcoding +30 minutes", async () => {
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
    const primed = await tokenProvider.getToken();
    expect(primed.ok).toBe(true);

    const warnings: string[] = [];
    let seenExpiry: Date | undefined;
    let resolveSeen: (() => void) | undefined;
    const seen = new Promise<void>((r) => {
      resolveSeen = r;
    });
    const recordingProxy: GitProxy = {
      async openSession(opts) {
        seenExpiry = opts.credentialExpiry;
        resolveSeen?.();
        return { ok: false, error: { code: "stop_test", message: "captured expiry" } };
      },
      async closeSession() {
        return { ok: true, value: undefined };
      },
      async sessionPushes() {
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
        err: (msg) => {
          warnings.push(msg);
        },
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
      const created = (await res.json()) as { runId: string };
      await Promise.race([
        seen,
        new Promise((_, rej) =>
          setTimeout(async () => {
            const detail = await fetch(`${origin}/api/v0/runs/${created.runId}`).then((r) =>
              r.json(),
            );
            rej(
              new Error(
                `timed out waiting for openSession; run=${JSON.stringify(detail)}; warnings=${warnings.join(" | ")}`,
              ),
            );
          }, 2_000),
        ),
      ]);
      expect(seenExpiry).toBeDefined();
      expect(seenExpiry?.getTime()).toBeLessThanOrEqual(tokenExpiresAt);
    } finally {
      await started.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

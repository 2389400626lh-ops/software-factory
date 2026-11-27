/**
 * The integrations' settings and secrets (P2-39): the credential store's two backends, what
 * `loadIntegrations` reads from factory.yaml and the store, and `--hooks-port`. Synthetic
 * configuration; every secret is a `test-token-…`.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Integrations } from "@agentrail/contracts";
import { compileFactory, type FactoryDocument } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentLoader } from "../src/agent-loader.ts";
import { parseUpArgs } from "../src/up-args.ts";
import { loadIntegrations } from "../src/up-integrations.ts";
import { fileSecretStore, keychainSecretStore, memorySecretStore } from "../src/up-secrets.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p2-39-secrets-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const posix = process.platform !== "win32";

describe("the credential store", () => {
  it("keeps one 0600 file per secret in a 0700 directory, and refuses one others can read", async () => {
    const store = fileSecretStore(join(dir, "secrets"));
    expect(await store.get("slack.app_token")).toBeUndefined();
    await store.set("mcp.vault_key", "dGVzdC10b2tlbi12YXVsdA");
    expect(await store.get("mcp.vault_key")).toBe("dGVzdC10b2tlbi12YXVsdA");
    if (posix) {
      expect(statSync(join(dir, "secrets")).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, "secrets", "mcp.vault_key")).mode & 0o777).toBe(0o600);
    }
    // What the owner stored by hand: the value, without its trailing newline.
    writeFileSync(join(dir, "secrets", "slack.app_token"), "test-token-xapp-1\n", { mode: 0o600 });
    expect(await store.get("slack.app_token")).toBe("test-token-xapp-1");
    if (posix) {
      chmodSync(join(dir, "secrets", "slack.app_token"), 0o644);
      await expect(store.get("slack.app_token")).rejects.toThrow(/readable by other users/);
      chmodSync(join(dir, "secrets"), 0o755);
      await expect(store.get("mcp.vault_key")).rejects.toThrow(/open to other users/);
    }
    // Only names, and only what factory up makes, are written.
    await expect(store.get("../escape")).rejects.toThrow(/not a secret name/);
    await expect(store.set("push.vapid_key", "has a space")).rejects.toThrow(/base64url/);
    expect(store.howToStore("slack.bot_token")).toContain(join(dir, "secrets", "slack.bot_token"));
  });

  it("asks the macOS Keychain through security, with every secret written on standard input", async () => {
    const calls: { args: readonly string[]; input?: string }[] = [];
    const store = keychainSecretStore(async (_command, args, input) => {
      calls.push({ args, ...(input === undefined ? {} : { input }) });
      if (args[0] === "find-generic-password")
        return args.includes("slack.app_token")
          ? { code: 0, stdout: "test-token-xapp-1\n", stderr: "" }
          : { code: 44, stdout: "", stderr: "not found" };
      return { code: 0, stdout: "", stderr: "" };
    });
    expect(await store.get("slack.app_token")).toBe("test-token-xapp-1");
    expect(await store.get("slack.bot_token")).toBeUndefined();
    await store.set("mcp.vault_key", "dGVzdC10b2tlbi12YXVsdA");
    const write = calls.at(-1);
    expect(write?.args).toEqual(["-i"]);
    expect(write?.input).toContain("-a mcp.vault_key -w dGVzdC10b2tlbi12YXVsdA");
    expect(calls.every((c) => !c.args.includes("dGVzdC10b2tlbi12YXVsdA"))).toBe(true);
    expect(store.howToStore("slack.bot_token")).toBe(
      "security add-generic-password -U -s agentrail-factory -a slack.bot_token -w",
    );
  });
});

const FACTORY = {
  apiVersion: "factory/v1beta1",
  kind: "Factory",
  metadata: { name: "acme" },
  spec: {
    pools: { workers: { providers: [{ type: "local", isolation: "direct" }] } },
    routing: [{ default: "workers" }],
    defaults: { runner: "default", harness: "claude-code" },
  },
};
const RUNNER = {
  apiVersion: "factory/v1beta1",
  kind: "Runner",
  metadata: { name: "default" },
  spec: { verify_commands: { test: "true" } },
};
const WORKFLOW = (profile?: string) => ({
  apiVersion: "factory/v1beta1",
  kind: "WorkflowTemplate",
  metadata: { name: "acme.triage", version: 1 },
  spec: {
    artifacts: { change: { type: "git/change" } },
    stages: [
      {
        id: "implement",
        kind: "agent",
        agent: "implement",
        ...(profile ? { profile } : {}),
        permissions: "workspace_write",
        outputs: ["change"],
      },
    ],
  },
});
const PROFILE = {
  apiVersion: "factory/v1beta1",
  kind: "TaskProfile",
  metadata: { name: "tracker" },
  spec: { mcp: [{ server: "tracker", tools: ["list_issues"] }], context: { budget_tokens: 10 } },
};

async function factoryWith(profile: boolean) {
  const docs: FactoryDocument[] = [
    { file: ".factory/factory.yaml", data: FACTORY },
    { file: ".factory/runners/default.yaml", data: RUNNER },
    { file: ".factory/workflows/acme.yaml", data: WORKFLOW(profile ? "tracker" : undefined) },
    ...(profile ? [{ file: ".factory/profiles/tracker.yaml", data: PROFILE }] : []),
  ];
  const compiled = await compileFactory(docs, { loadAgent: agentLoader(join(dir, ".factory")) });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  return compiled.value;
}

const tracker: Integrations["mcp"] = {
  servers: {
    tracker: {
      resource: "https://tracker.example/mcp",
      issuer: "https://authorization.example",
      token_endpoint: "https://authorization.example/token",
      client_id: "https://factory.example/client.json",
      scopes: ["read"],
    },
  },
};

describe("loadIntegrations", () => {
  const load = async (
    integrations: Integrations | undefined,
    options: { profile?: boolean; sources?: { id?: string; type: string; filter?: object }[] } = {},
    secrets = memorySecretStore(),
  ) =>
    loadIntegrations({
      integrations,
      sources: (options.sources ?? []).map((s) => ({ ...s, workflow: "acme.triage" })) as never,
      factory: await factoryWith(options.profile === true),
      name: "acme",
      secrets: () => secrets,
      hooks: true,
    });

  it("makes the MCP and VAPID keys once, and reads the same ones at the next start", async () => {
    const secrets = memorySecretStore();
    const config: Integrations = { mcp: tracker, push: { subject: "mailto:owner@example.test" } };
    const first = await load(config, { profile: true }, secrets);
    expect([...secrets.values.keys()].sort()).toEqual([
      "mcp.client_key",
      "mcp.vault_key",
      "push.vapid_key",
    ]);
    expect(first.warnings.join(" ")).toContain("Publish its public key");
    const kept = new Map(secrets.values);
    const second = await load(config, { profile: true }, secrets);
    expect(secrets.values).toEqual(kept);
    expect(second.warnings).toEqual([]);
    expect(second.mcp?.vaultKey).toEqual(first.mcp?.vaultKey);
    expect(second.webPush?.privateKey).toEqual(first.webPush?.privateKey);
    expect(second.mcp).toMatchObject({
      team: "acme",
      grants: [{ server: "tracker", tools: ["list_issues"] }],
      upstreams: [{ server: "tracker", tokenEndpoint: "https://authorization.example/token" }],
    });
  });

  it("says what nothing serves, and refuses what can't be wired", async () => {
    // A profile's MCP servers without integrations.mcp: its agents run without them, as before.
    expect((await load(undefined, { profile: true })).warnings.join(" ")).toContain(
      "integrations.mcp isn't configured",
    );
    // Slack sources without the Slack app receive nothing.
    expect(
      (await load(undefined, { sources: [{ id: "cmd", type: "slack.command" }] })).warnings,
    ).toEqual([expect.stringContaining("need the Slack app")]);
    await expect(load({ mcp: { servers: {} } as never }, { profile: true })).rejects.toThrow(
      /doesn't define: tracker/,
    );
    await expect(
      load({
        linear: {
          source: "linear",
          organization: "00000000-0000-4000-8000-000000000001",
          app_user: "00000000-0000-4000-8000-000000000002",
        },
      }),
    ).rejects.toThrow(/intake source linear, which factory.yaml doesn't define/);
  });

  it("leaves a push source without an id unrouted, as before, and says so", async () => {
    const loaded = await load(undefined, { sources: [{ type: "pagerduty.incident_triggered" }] });
    expect(loaded.push).toBeUndefined();
    expect(loaded.warnings).toEqual([expect.stringContaining("have no id")]);
  });

  it("takes every line of a source's signing secret, for rotation", async () => {
    const secrets = memorySecretStore({
      "intake.alerts.signing_secret": "test-token-new\ntest-token-old\n",
    });
    const loaded = await load(
      undefined,
      { sources: [{ id: "alerts", type: "sentry.issue_alert" }] },
      secrets,
    );
    expect(loaded.push?.sourceSecrets).toEqual([
      { sourceId: "alerts", secrets: ["test-token-new", "test-token-old"] },
    ]);
  });
});

describe("--hooks-port", () => {
  it("needs --agents, and a port of its own", () => {
    expect(parseUpArgs(["--hooks-port", "7400"])).toEqual({
      ok: false,
      message: "--hooks-port requires --agents",
    });
    expect(parseUpArgs(["--agents", "--hooks-port", "7347"])).toMatchObject({
      ok: false,
      message: "--hooks-port must differ from --port",
    });
    expect(parseUpArgs(["--agents", "--hooks-port", "x"])).toMatchObject({ ok: false });
    expect(parseUpArgs(["--agents", "--hooks-port=0"])).toMatchObject({
      ok: true,
      args: { hooksPort: 0 },
    });
  });
});

it("keeps the store's directory private when it makes it", () => {
  const nested = join(dir, "a", "secrets");
  mkdirSync(join(dir, "a"), { recursive: true });
  const store = fileSecretStore(nested);
  return store.set("mcp.vault_key", "dGVzdA").then(() => {
    if (posix) expect(statSync(nested).mode & 0o777).toBe(0o700);
  });
});

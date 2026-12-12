/**
 * What holds when the gateway is not the thing doing the refusing: the
 * upstream servers' own audience checks, the broker's own client checks, and
 * the rule that no credential ever reaches the agent.
 */
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import {
  CLIENT_ASSERTION_TYPE,
  generateSigningKey,
  type SigningKey,
  signClientAssertion,
  TOKEN_EXCHANGE_GRANT,
} from "@agentrail/broker";
import { beforeEach, describe, expect, it } from "vitest";
import {
  BROKER_ISSUER,
  GATEWAY_AUDIENCE,
  GATEWAY_CLIENT_ID,
  HOST,
  NEGATIVE_GATEWAY_AUDIENCE,
  NEGATIVE_GATEWAY_CLIENT_ID,
  PORTS,
  RUN_ISSUER,
  TRACKER_RESOURCE,
  UPSTREAM_AS_ISSUER,
  WIKI_RESOURCE,
} from "../src/config.ts";
import { loadCoordinatorKey, startRun } from "../src/coordinator.ts";
import {
  callTool,
  INITIALIZE,
  listTools,
  openSession,
  request,
  resetUpstreamAudits,
  rpc,
  TOKEN_SHAPED,
  transcript,
  upstreamAudit,
} from "./support.ts";

let coordinator: SigningKey;
beforeEach(async () => {
  coordinator ??= await loadCoordinatorKey();
  await resetUpstreamAudits();
});

const ACCESS_TOKEN = "urn:ietf:params:oauth:token-type:access_token";

describe("a token with the wrong audience is rejected upstream", () => {
  // What a misconfigured gateway does to these checks is in ../negative-controls.
  it("a run token presented straight to an upstream server is refused", async () => {
    const run = await startRun(coordinator, { profile: "repo-admin" });
    const reply = await rpc(`${HOST.tracker}/mcp`, run.token, request("initialize", INITIALIZE));
    expect(reply.status).toBe(401);
    // RFC 9728: the server points at its own metadata rather than accepting the token.
    expect(reply.headers.get("www-authenticate")).toContain("resource_metadata=");

    const [seen] = (await upstreamAudit("tracker")).tokens;
    expect(seen?.accepted).toBe(false);
    expect(seen?.aud).toBe(GATEWAY_AUDIENCE);
    expect((await upstreamAudit("tracker")).methods).toEqual([]);
  });

  it("an upstream server refuses a request with no token at all", async () => {
    const reply = await rpc(`${HOST.wiki}/mcp`, undefined, request("tools/list"));
    expect(reply.status).toBe(401);
    expect((await upstreamAudit("wiki")).unauthenticated).toBe(1);
  });
});

describe("the broker cannot be used directly", () => {
  function exchangeForm(runToken: string, extra: Record<string, string> = {}): URLSearchParams {
    return new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT,
      subject_token: runToken,
      subject_token_type: ACCESS_TOKEN,
      resource: TRACKER_RESOURCE,
      ...extra,
    });
  }
  async function post(form: URLSearchParams) {
    const response = await fetch(`${HOST.broker}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
    });
    const text = await response.text();
    transcript.push(text);
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
  }

  it("a valid run token alone does not buy an upstream token", async () => {
    // If an agent ever got hold of its run token and could reach the broker,
    // it still could not exchange it: the broker wants the gateway's signature.
    const run = await startRun(coordinator, { profile: "repo-admin" });
    const bare = await post(exchangeForm(run.token));
    expect(bare.status).toBe(401);
    expect(bare.body.error).toBe("invalid_client");
    expect(bare.body.access_token).toBeUndefined();

    const attacker = await generateSigningKey();
    const assertion = await signClientAssertion(attacker, {
      clientId: GATEWAY_CLIENT_ID,
      audience: BROKER_ISSUER,
      now: Math.floor(Date.now() / 1000),
    });
    const impersonated = await post(
      exchangeForm(run.token, {
        client_id: GATEWAY_CLIENT_ID,
        client_assertion_type: CLIENT_ASSERTION_TYPE,
        client_assertion: assertion,
      }),
    );
    expect(impersonated.status).toBe(401);
    expect(impersonated.body.access_token).toBeUndefined();

    const selfAsserted = await post(
      exchangeForm(run.token, {
        client_assertion_type: CLIENT_ASSERTION_TYPE,
        client_assertion: run.token,
      }),
    );
    expect(selfAsserted.status).toBe(401);
  });

  it("a run token is not an admin credential", async () => {
    const run = await startRun(coordinator, { profile: "repo-admin" });
    const response = await fetch(`${HOST.broker}/admin/commands`, {
      method: "POST",
      headers: { authorization: `Bearer ${run.token}` },
    });
    expect(response.status).toBe(401);
    // The run is still alive: the refused command did nothing.
    const session = await openSession(run.token);
    expect(await listTools(run.token, session)).toContain("tracker_delete_repo");
  });

  it("the upstream authorization server refuses a caller without the broker's key", async () => {
    const response = await fetch(`${HOST.upstreamAs}/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: "sim_rt_guess",
        resource: TRACKER_RESOURCE,
      }),
    });
    expect(response.status).toBe(401);
    const grants = await fetch(`${HOST.upstreamAs}/sim/grants`, {
      method: "POST",
      body: new URLSearchParams({ subject: "bot:acme", resource: TRACKER_RESOURCE, scope: "x" }),
    });
    expect(grants.status).toBe(401);
  });
});

describe("no credential reaches the agent", () => {
  it("published key sets hold public keys only", async () => {
    for (const url of [
      `${HOST.coordinator}/.well-known/jwks.json`,
      `${HOST.broker}/.well-known/jwks.json`,
      `${HOST.upstreamAs}/.well-known/jwks.json`,
    ]) {
      const { keys } = (await (await fetch(url)).json()) as { keys: Record<string, unknown>[] };
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) {
        expect(key.kty).toBe("EC");
        expect(key.d).toBeUndefined();
        expect(key.k).toBeUndefined();
      }
    }
  });

  it("nothing token-shaped appears in anything the gateway or broker sent back", async () => {
    // Exercise the success and the failure paths once more, then scan every
    // response body and header these tests received.
    const run = await startRun(coordinator, { profile: "bugfix-small" });
    const session = await openSession(run.token);
    await listTools(run.token, session);
    await callTool(run.token, session, "tracker_read_issue", { id: "1" });
    await callTool(run.token, session, "wiki_search_pages", { query: "q" });
    await callTool(run.token, session, "tracker_delete_repo", { repo: "web" });
    await rpc(HOST.gateway, undefined, request("tools/list"));

    expect(transcript.length).toBeGreaterThan(8);
    for (const entry of transcript) {
      expect(entry.includes(run.token)).toBe(false);
      // Encrypted session ids are opaque base64; they must not be JWT-shaped either.
      expect(TOKEN_SHAPED.test(entry)).toBe(false);
      expect(/refresh_token/i.test(entry)).toBe(false);
    }
    // The upstream servers did receive tokens, so the scan had something to find.
    expect((await upstreamAudit("tracker")).tokens.length).toBeGreaterThan(0);
  });

  it("session ids are opaque", async () => {
    const run = await startRun(coordinator, { profile: "bugfix-small" });
    const session = await openSession(run.token);
    // Without SESSION_KEY agentgateway emits readable base64 JSON naming the targets.
    // Don't check a single leading byte like `decoded.startsWith("{")`: with encryption on,
    // a random nonce starts with 0x7b ('{') in 1 of 256 runs.
    const decoded = Buffer.from(session, "base64").toString("latin1");
    for (const readable of ["tracker", "wiki", "mcp", '"t"', run.claims.run_id]) {
      expect(decoded.includes(readable)).toBe(false);
    }
    expect(() => JSON.parse(decoded) as unknown).toThrow();
    // Encrypted with a random nonce: the same run gets a different id each time.
    expect(await openSession(run.token)).not.toBe(session);
  });
});

describe("the default deployment is exactly the agent-facing gateway", () => {
  /** A config file without its comments, so a commented-out line never counts. */
  async function source(path: string): Promise<string> {
    const text = await readFile(new URL(path, import.meta.url), "utf8");
    return text
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
  }
  const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

  it("names the same issuers, audiences, resources and ports as the spike's constants", async () => {
    const yaml = await source("../gateway/config.yaml");
    for (const expected of [
      `issuer: ${RUN_ISSUER}`,
      `- ${GATEWAY_AUDIENCE}`,
      `url: ${RUN_ISSUER}/.well-known/jwks.json`,
      `- ${TRACKER_RESOURCE}`,
      `- ${WIKI_RESOURCE}`,
      `host: ${TRACKER_RESOURCE}`,
      `host: ${WIKI_RESOURCE}`,
      `host: ${new URL(BROKER_ISSUER).host}`,
      `assertionAudience: ${BROKER_ISSUER}`,
      `clientId: ${GATEWAY_CLIENT_ID}`,
      `port: ${PORTS.gateway}`,
    ]) {
      expect(yaml.includes(expected)).toBe(true);
    }
    expect(UPSTREAM_AS_ISSUER.startsWith("http://upstream-as:")).toBe(true);
  });

  it("has one port, one listener and one route, with every control on and nothing else", async () => {
    // The whole file is checked, not a slice of it: anything added to the
    // default gateway config has to be accounted for here.
    const yaml = await source("../gateway/config.yaml");

    // One bind, one listener, one route, two targets.
    expect(count(yaml, /^\s*- port: /gm)).toBe(1);
    expect(count(yaml, /^\s*listeners:/gm)).toBe(1);
    expect(count(yaml, /^\s*protocol: /gm)).toBe(1);
    expect(count(yaml, /^\s*routes:/gm)).toBe(1);
    expect(count(yaml, /^\s*matches:/gm)).toBe(1);
    expect(count(yaml, /^\s*backends:/gm)).toBe(1);
    expect(yaml.match(/^\s*- name: .*$/gm)?.map((line) => line.trim())).toEqual([
      "- name: agents",
      "- name: mcp",
      "- name: tracker",
      "- name: wiki",
    ]);
    expect(yaml).toContain("exact: /mcp");

    // The route: strict JWT auth for this gateway's audience only, and one allow rule.
    expect(count(yaml, /jwtAuth:/g)).toBe(1);
    expect(count(yaml, /mode: strict/g)).toBe(1);
    expect(count(yaml, /^\s*audiences:\n\s*- .*\n(?!\s*- )/gm)).toBe(1);
    expect(yaml).toContain("requiredClaims: [exp, nbf, aud, iss, sub]");
    expect(count(yaml, /mcpAuthorization:/g)).toBe(1);
    expect(yaml.match(/^\s*- (allow|deny): .*$/gm)?.map((line) => line.trim())).toEqual([
      '- allow: "mcp.tool.target in jwt.allowed && mcp.tool.name in jwt.allowed[mcp.tool.target].tools"',
    ]);

    // Every target: its own condition, an uncached exchange at the broker, fail closed.
    expect(count(yaml, /failureMode: failClosed/g)).toBe(1);
    expect(count(yaml, /prefixMode: always/g)).toBe(1);
    expect(count(yaml, /condition: /g)).toBe(2);
    expect(count(yaml, /backendAuth:/g)).toBe(2);
    expect(count(yaml, /oauthTokenExchange:/g)).toBe(2);
    expect(count(yaml, /maxEntries: /g)).toBe(2);
    expect(count(yaml, /maxEntries: 0\b/g)).toBe(2);
    expect(count(yaml, /method: privateKeyJwt/g)).toBe(2);

    // Nothing that weakens it, and no YAML aliases that could carry such a thing in.
    expect(yaml).not.toContain("passthrough");
    expect(yaml).not.toContain("failOpen");
    expect(yaml).not.toMatch(/[&*][A-Za-z][\w-]*\s*$/m);
    expect(yaml).not.toContain(String(PORTS.misconfigured));
    expect(yaml).not.toContain(NEGATIVE_GATEWAY_CLIENT_ID);
    expect(yaml).not.toContain(NEGATIVE_GATEWAY_AUDIENCE);

    // The admin and stats listeners are off, and the access log has no query strings.
    expect(yaml).toContain('adminAddr: "off"');
    expect(yaml).toContain('statsAddr: "off"');
    expect(yaml).toMatch(/remove:\s+- http\.path\s+add:\s+http\.path: request\.path\b/);
  });

  it("starts no negative control, publishes loopback ports only, and keys the gateway's sessions", async () => {
    const compose = await source("../docker-compose.yaml");
    expect(compose).not.toContain(String(PORTS.misconfigured));
    expect(compose).not.toMatch(/negative/i);
    expect(compose).not.toContain("NEGATIVE_CONTROL_GATEWAY_JWKS_FILE");
    const published = compose.match(/"[\d.:]*\d+:\d+"/g) ?? [];
    expect(published.length).toBe(6);
    for (const port of published) expect(port.startsWith('"127.0.0.1:')).toBe(true);
    // SESSION_KEY comes from a file generated at runtime; the config is mounted read-only.
    expect(compose).toContain("env_file: ./.run/keys/gateway.env");
    expect(compose).toContain("./gateway/config.yaml:/etc/agentgateway/config.yaml:ro");
    // One gateway image in the default stack.
    expect(count(compose, /image: cr\.agentgateway\.dev\//g)).toBe(1);
  });

  it("nothing answers on the negative-control port unless that overlay is on", async () => {
    const overlay = spawnSync(
      "docker",
      ["ps", "-q", "--filter", "name=^sf-p0-08-gateway-negative$"],
      { encoding: "utf8" },
    );
    expect(overlay.status).toBe(0);
    const reachable = await fetch(`${HOST.misconfigured}/no-rules/mcp`, { method: "POST" }).then(
      () => true,
      () => false,
    );
    // Open exactly when the opt-in container runs: the default stack never listens here.
    expect(reachable).toBe(overlay.stdout.trim() !== "");
  });
});

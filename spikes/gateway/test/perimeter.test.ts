/**
 * What holds when the gateway is not the thing doing the refusing: the
 * upstream servers' own audience checks, the broker's own client checks, and
 * the rule that no credential ever reaches the agent.
 */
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
  toolText,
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

  it("a gateway that passes the run token through gets it refused upstream", async () => {
    // Listener 59002 route /passthrough forwards the agent's token as is: the
    // "token passthrough" the MCP authorization spec forbids.
    const run = await startRun(coordinator, { profile: "repo-admin" });
    const url = `${HOST.misconfigured}/passthrough/mcp`;
    const init = await rpc(url, run.token, request("initialize", INITIALIZE));
    expect(init.status).not.toBe(200);
    expect(init.sessionId).toBeUndefined();

    const tracker = await upstreamAudit("tracker");
    expect(tracker.tokens.length).toBeGreaterThan(0);
    for (const token of tracker.tokens) {
      expect(token.accepted).toBe(false);
      expect(token.aud).toBe(GATEWAY_AUDIENCE);
    }
    expect(tracker.methods).toEqual([]);
    expect(tracker.calls).toEqual([]);
  });

  it("a gateway that sends one server's token to another gets it refused upstream", async () => {
    // Listener 59002 route /wrong-audience sends the wiki a token exchanged for the tracker.
    const run = await startRun(coordinator, { profile: "bugfix-small" });
    const url = `${HOST.misconfigured}/wrong-audience/mcp`;
    const init = await rpc(url, run.token, request("initialize", INITIALIZE));
    expect(init.status).not.toBe(200);

    const wiki = await upstreamAudit("wiki");
    expect(wiki.tokens.length).toBeGreaterThan(0);
    for (const token of wiki.tokens) {
      // A real upstream token, validly signed and unexpired, for the wrong server.
      expect(token.accepted).toBe(false);
      expect(token.aud).toBe(TRACKER_RESOURCE);
      expect(token.reason).toBe("bad aud");
      expect(token.expiresIn).toBeGreaterThan(0);
    }
    expect(wiki.methods).toEqual([]);
  });

  it("an upstream server refuses a request with no token at all", async () => {
    const reply = await rpc(`${HOST.wiki}/mcp`, undefined, request("tools/list"));
    expect(reply.status).toBe(401);
    expect((await upstreamAudit("wiki")).unauthenticated).toBe(1);
  });
});

describe("a gateway with no authorization rules (documented failure mode)", () => {
  it("lists every tool, and the token's scope is then the only thing left", async () => {
    // agentgateway allows everything when a route has no mcpAuthorization rules.
    // This test pins that behaviour down, so nobody assumes default-deny.
    const run = await startRun(coordinator, { profile: "triage-readonly" });
    const url = `${HOST.misconfigured}/no-rules/mcp`;
    const session = await openSession(run.token, url);
    expect(await listTools(run.token, session, url)).toEqual([
      "tracker_comment_issue",
      "tracker_delete_repo",
      "tracker_read_issue",
    ]);
    // The broker still only gave this run `issues:read`, so the upstream server
    // itself refuses the destructive call.
    const reply = await callTool(run.token, session, "tracker_delete_repo", { repo: "web" }, url);
    expect(toolText(reply)).toBeUndefined();
    expect(reply.text).toContain("insufficient_scope");
    expect((await upstreamAudit("tracker")).calls.map((call) => call.outcome)).toEqual([
      "insufficient_scope",
    ]);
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
    await rpc(`${HOST.misconfigured}/passthrough/mcp`, run.token, request("tools/list"));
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
    const run = await startRun(coordinator, { profile: "triage-readonly" });
    const session = await openSession(run.token);
    // Without SESSION_KEY agentgateway emits readable base64 JSON naming the targets.
    const decoded = Buffer.from(session, "base64").toString("latin1");
    expect(decoded.includes("tracker")).toBe(false);
    expect(decoded.startsWith("{")).toBe(false);
  });
});

describe("the gateway config matches the spike's constants", () => {
  it("names the same issuers, audiences, resources and ports", async () => {
    const yaml = await readFile(new URL("../gateway/config.yaml", import.meta.url), "utf8");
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
      `port: ${PORTS.misconfigured}`,
    ]) {
      expect(yaml.includes(expected)).toBe(true);
    }
    expect(UPSTREAM_AS_ISSUER.startsWith("http://upstream-as:")).toBe(true);

    // The agent-facing listener must carry an allow rule, strict JWT auth, an
    // uncached exchange and fail-closed fanout. Everything before the
    // negative-test listener is the real config.
    const real = yaml.slice(0, yaml.indexOf(`- port: ${PORTS.misconfigured}`));
    expect(real).toMatch(/mcpAuthorization:\s+rules:\s+(#.*\s+)*- allow: /);
    expect(real).toContain("mode: strict");
    expect(real).toContain("failureMode: failClosed");
    expect(real).not.toContain("passthrough");
    expect(real).not.toContain("failOpen");
    expect(real.match(/maxEntries: 0/g)?.length).toBe(2);
    expect(real.match(/condition: /g)?.length).toBe(2);
    // The access log must not print query strings (a token could be in one).
    expect(real).toMatch(/remove:\s+- http\.path\s+add:\s+http\.path: request\.path\b/);
  });
});

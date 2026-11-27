import { afterEach, describe, expect, it } from "vitest";
import { createUpstreamTokenSource } from "../src/index.ts";
import { clientMetadataDocument, endpoint } from "../src/oauth-discovery.ts";
import { connectionHandler } from "../src/oauth-handler.ts";
import { connectOAuth } from "../src/oauth-onboarding.ts";
import { clientUrl, oauthFixture, subject } from "./oauth-fixture.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
});
describe("MCP connections", () => {
  for (const fault of ["verifier", "issuer", "metadata", "scope"]) {
    it(`rejects ${fault} before storing a grant`, async () => {
      const f = await oauthFixture(cleanup, fault);
      const result = await connectOAuth(f.config, subject, false, f.rt);
      expect(result.ok).toBe(false);
      if (fault === "scope") expect(f.revoked.sort()).toEqual(["access_token", "refresh_token"]);
      expect(f.exchanges()).toBe(["verifier", "scope"].includes(fault) ? 1 : 0);
      expect((await f.broker.preflight(subject, [f.config]))[0]?.reason).toBe("needs_connection");
    });
  }
  it("continues waiting after callbacks with invalid state", async () => {
    const f = await oauthFixture(cleanup, "stray");
    const result = await connectOAuth(f.config, subject, false, f.rt);
    expect(f.callbackStatuses).toEqual([400, 400, 400]);
    expect(result.ok).toBe(true);
  });
  it("authenticates onboarding with the issuer audience used for refresh", async () => {
    const f = await oauthFixture(cleanup);
    expect((await connectOAuth(f.config, subject, false, f.rt)).ok).toBe(true);
  });
  it("restricts resource metadata and AS endpoints to their own origins", () => {
    const resource = "https://resource.test/mcp",
      issuer = "https://issuer.test";
    const config = {
      resource,
      issuer,
      scopes: [],
      additionalOrigins: [resource, "https://tokens.test"],
    };
    expect(() => endpoint(resource, config)).toThrow();
    expect(() => endpoint(issuer, config, "resource")).toThrow();
    expect(endpoint("https://tokens.test/token", config).origin).toBe("https://tokens.test");
    for (const host of ["[::1]", "10.0.0.1", "169.254.169.254", "100.64.0.1"]) {
      const url = `https://${host}`;
      expect(() => endpoint(url, { ...config, issuer: url })).toThrow();
    }
  });
  it("honors the composition root's transport refusal before prompting", async () => {
    const f = await oauthFixture(cleanup);
    const calls: string[] = [];
    const result = await connectOAuth(f.config, subject, false, {
      ...f.rt,
      transport: async (url: URL) => {
        calls.push(url.href);
        throw new Error("egress denied");
      },
    });
    expect(calls).toEqual([f.config.resource]);
    expect(result.ok).toBe(false);
    expect(f.exchanges()).toBe(0);
  });
  for (const mode of ["cimd", "dcr", "device"]) {
    it(`connects using ${mode} and refreshes through the broker vault`, async () => {
      const f = await oauthFixture(cleanup, mode);
      const result = await connectOAuth(f.config, subject, mode === "device", f.rt);
      expect(result).toEqual({ ok: true, value: undefined });
      expect(await f.broker.preflight(subject, [f.config])).toEqual([]);
      const source = createUpstreamTokenSource({
        vault: f.vault,
        fetch,
        clientKey: f.rt.key,
        now: () => Math.floor(Date.now() / 1000),
      });
      const refreshed = await source.get({
        resource: f.upstream,
        scopes: ["read"],
        subject,
        runId: "test-run",
      });
      expect(refreshed.ok).toBe(true);
      expect(f.as.stats.refreshCalls).toBe(1);
      if (mode === "device") expect(f.sleeps).toEqual([5000, 10000, 10000]);
      if (mode === "dcr") {
        expect((await connectOAuth(f.config, subject, false, f.rt)).ok).toBe(true);
        expect(f.registrations()).toBe(1);
      }
    });
  }
  it("keeps a working refresh token where revoking an access token revokes its refresh token too", async () => {
    const f = await oauthFixture(cleanup, "cascade");
    expect(await connectOAuth(f.config, subject, false, f.rt)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(f.revoked).toEqual([]);
    const source = createUpstreamTokenSource({
      vault: f.vault,
      fetch,
      clientKey: f.rt.key,
      now: () => Math.floor(Date.now() / 1000),
    });
    const refreshed = await source.get({
      resource: f.upstream,
      scopes: ["read"],
      subject,
      runId: "test-run",
    });
    expect(refreshed.ok).toBe(true);
  });

  it("serves the configured public document and checks the caller's permission before discovery", async () => {
    const f = await oauthFixture(cleanup);
    const permissions: string[] = [];
    const handler = connectionHandler({
      ...f.rt,
      servers: new Map([["tracker", f.config]]),
      authorize: async (_request, permission) => {
        permissions.push(permission);
        return undefined;
      },
    });
    const metadata = (await (await handler(new Request(clientUrl))).json()) as ReturnType<
      typeof clientMetadataDocument
    >;
    expect(metadata.client_id).toBe(clientUrl);
    expect(metadata.jwks.keys[0]?.d).toBeUndefined();
    expect(() => clientMetadataDocument("http://factory.test/client", f.rt.key)).toThrow();
    for (const target of ["own", "team"]) {
      expect(
        (
          await handler(
            new Request(`http://localhost/api/v0/connections/tracker/${target}/browser`, {
              method: "POST",
            }),
          )
        ).status,
      ).toBe(403);
    }
    expect(permissions).toEqual(["work_items.create", "connections.manage"]);
  });
  it("ends the response stream when the request aborts and cleans up the issued grant", async () => {
    const f = await oauthFixture(cleanup);
    const active = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const abort = new AbortController();
    const handler = connectionHandler({
      ...f.rt,
      servers: new Map([["tracker", f.config]]),
      authorize: async () => subject,
      async brokerFor(upstream) {
        active.resolve();
        await resume.promise;
        return f.rt.brokerFor(upstream);
      },
    });
    const response = await handler(
      new Request("http://localhost/api/v0/connections/tracker/own/device", {
        method: "POST",
        signal: abort.signal,
      }),
    );
    const body = response.text();
    await active.promise;
    abort.abort();
    resume.resolve();
    await expect(body).rejects.toThrow();
    expect(f.revoked.sort()).toEqual(["access_token", "refresh_token"]);
    expect(await f.broker.preflight(subject, [f.config])).toHaveLength(1);
  });
  for (const revoke of [false, true]) {
    it(`streams the device prompt and rechecks the actor before storage (revoked=${revoke})`, async () => {
      const f = await oauthFixture(cleanup);
      let checks = 0;
      const handler = connectionHandler({
        ...f.rt,
        servers: new Map([["tracker", f.config]]),
        authorize: async () => {
          checks++;
          return revoke && checks === 2 ? undefined : subject;
        },
      });
      const response = await handler(
        new Request("http://localhost/api/v0/connections/tracker/own/device", { method: "POST" }),
      );
      const events = (await response.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events).toEqual([
        { prompt: { url: `${f.config.issuer}/verify`, userCode: "TEST-CODE" } },
        revoke ? { error: "Connection permission revoked" } : { connected: true },
      ]);
      // A stored grant keeps both tokens (P2-R2c N1); a refused one revokes both.
      expect(f.revoked.sort()).toEqual(revoke ? ["access_token", "refresh_token"] : []);
      expect(await f.broker.preflight(subject, [f.config])).toHaveLength(revoke ? 1 : 0);
    });
  }
});

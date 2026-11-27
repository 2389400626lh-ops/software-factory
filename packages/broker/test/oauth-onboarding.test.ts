import { afterEach, describe, expect, it } from "vitest";
import { createUpstreamTokenSource } from "../src/index.ts";
import { clientMetadataDocument } from "../src/oauth-discovery.ts";
import { connectionHandler } from "../src/oauth-handler.ts";
import { connectOAuth } from "../src/oauth-onboarding.ts";
import { clientUrl, oauthFixture, subject } from "./oauth-fixture.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
});
describe("MCP connections", () => {
  for (const fault of ["state", "verifier", "issuer", "metadata", "scope"]) {
    it(`rejects ${fault} before storing a grant`, async () => {
      const f = await oauthFixture(cleanup, fault);
      const result = await connectOAuth(f.config, subject, false, f.rt);
      expect(result.ok).toBe(false);
      expect(f.exchanges()).toBe(["verifier", "scope"].includes(fault) ? 1 : 0);
      expect((await f.broker.preflight(subject, [f.config]))[0]?.reason).toBe("needs_connection");
    });
  }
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
            new Request(`http://localhost/api/connections/tracker/${target}/browser`, {
              method: "POST",
            }),
          )
        ).status,
      ).toBe(403);
    }
    expect(permissions).toEqual(["work_items.create", "connections.manage"]);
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
        new Request("http://localhost/api/connections/tracker/own/device", { method: "POST" }),
      );
      const events = (await response.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events).toEqual([
        { prompt: { url: `${f.config.issuer}/verify`, userCode: "TEST-CODE" } },
        revoke ? { error: "Connection permission revoked" } : { connected: true },
      ]);
      expect(await f.broker.preflight(subject, [f.config])).toHaveLength(revoke ? 1 : 0);
    });
  }
});

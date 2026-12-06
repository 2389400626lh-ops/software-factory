import { createOutboundTransport } from "@agentrail/net/outbound-transport";
import { describe, expect, it } from "vitest";
import { setup } from "./fixture.ts";

const denied = { ok: false, error: "delegated_access_denied" };
const success = { ok: true, value: "tool result" };

describe("delegated MCP access", () => {
  it("authenticates at both endpoints and reuses the broker-private resource token", async () => {
    const f = await setup();
    expect(await f.call()).toEqual(success);
    expect(await f.call()).toEqual(success);
    expect(f.state.calls).toEqual(["idp", "as"]);
    expect(f.state.dispatched).toBe(2);
  });
  it("refuses a grant signed outside the configured IdP key set", async () => {
    const f = await setup();
    f.state.wrongSigner = true;
    expect(await f.call()).toEqual(denied);
    expect(f.state.calls).toEqual(["idp"]);
  });
  it("fences expired run credentials while both the lease and cached token are live", async () => {
    const f = await setup();
    expect(await f.call()).toEqual(success);
    f.state.now = 150;
    expect(await f.call()).toEqual(denied);
    expect(await f.call({ runTokenExpiresAt: 170 })).toEqual(denied);
    expect(f.state.calls).toEqual(["idp", "as"]);
  });
  for (const [name, changes] of Object.entries({
    issuer: { iss: "https://other.example" },
    audience: { aud: "https://other.example" },
    mixedAudience: { aud: ["https://as.example", "https://other.example"] },
    resource: { resource: "https://tools.example/other" },
    mixedResource: { resource: ["https://tools.example/mcp", "https://tools.example/other"] },
    client: { client_id: "other" },
    subject: { sub: "other" },
    lifetime: { exp: 402 },
    expired: { exp: 101 },
    future: { iat: 110 },
    missingJti: { jti: "" },
    expanded: { scope: "admin read" },
    empty: { scope: "" },
    rar: { authorization_details: [] },
  })) {
    it(`rejects an ID-JAG with invalid ${name}`, async () => {
      const f = await setup();
      f.state.grant = changes;
      expect(await f.call()).toEqual(denied);
      expect(f.state.calls).toEqual(["idp"]);
    });
  }
  it("rejects an ID token presented as an ID-JAG", async () => {
    const f = await setup();
    f.state.typ = "JWT";
    expect(await f.call()).toEqual(denied);
    expect(f.state.calls).toEqual(["idp"]);
  });
  it("rejects a substituted identity before any outbound request", async () => {
    const f = await setup();
    f.state.identity = { sub: "other" };
    expect(await f.call()).toEqual(denied);
    expect(f.state.calls).toEqual([]);
  });
  for (const [name, changes] of Object.entries({
    issuer: { iss: "https://idp.example" },
    audience: { aud: "https://other.example" },
    resource: { resource: "https://tools.example/other" },
    subject: { sub: "other" },
    client: { client_id: "other" },
    expanded: { scope: "admin read" },
    lifetime: { exp: 420 },
  })) {
    it(`refuses resource token ${name} substitution`, async () => {
      const f = await setup();
      f.state.access = changes;
      expect(await f.call()).toEqual(denied);
      expect(f.state.calls).toEqual(["idp", "as"]);
      expect(f.state.dispatched).toBe(0);
    });
  }
  for (const stage of ["grant", "access"] as const) {
    it(`honors scope reduced at ${stage} on fresh and cached use`, async () => {
      const f = await setup();
      f.state[stage] = { scope: "read" };
      expect(await f.call()).toEqual(success);
      expect(await f.call({ tool: "write" })).toEqual(denied);
      expect(f.state.dispatched).toBe(1);
      expect(f.state.calls).toEqual(["idp", "as"]);
    });
  }
  it("intersects current directory, lease and tool policy at use time", async () => {
    const f = await setup();
    expect(await f.call()).toEqual(success);
    for (const dimension of ["directory", "lease", "allowed"] as const) {
      f.state[dimension] = ["write"];
      expect(await f.call()).toEqual(denied);
      f.state[dimension] = ["read", "write"];
    }
    expect(f.state.dispatched).toBe(1);
    expect(f.state.calls).toEqual(["idp", "as"]);
  });
  it("rejects duplicate jti independently at the resource AS and at the broker", async () => {
    const f = await setup();
    expect(await f.call()).toEqual(success);
    expect(await f.redeemAgain()).toEqual({ ok: false, error: "invalid_grant" });
    f.runs.register({
      runId: "other",
      jti: "other-jti",
      exp: 190,
      lease: { id: "lease", startedAt: 100, expiresAt: 200 },
    });
    expect(
      await f.call({ runId: "other", runTokenJti: "other-jti", runTokenExpiresAt: 190 }),
    ).toEqual(denied);
    expect(f.state.calls).toEqual(["idp", "as", "idp"]);
  });
  it("rejects lease loss while waiting for the IdP", async () => {
    const f = await setup();
    f.state.afterFirst = () => f.runs.revokeLease(f.use.runId, f.use.leaseId);
    expect(await f.call()).toEqual(denied);
    expect(f.state.calls).toEqual(["idp"]);
  });
  it("evicts on SCIM disable and exchanges anew for a reactivated generation", async () => {
    const f = await setup();
    expect(await f.call()).toEqual(success);
    f.active(false);
    f.active(true);
    f.state.jti = "2";
    expect(await f.call({ revocationGen: 1 })).toEqual(success);
    expect(f.state.calls).toEqual(["idp", "as", "idp", "as"]);
  });
  for (const when of ["afterFirst", "afterSecond", "cached"] as const) {
    it(`fences SCIM disable and reactivation of old grants at ${when}`, async () => {
      const f = await setup();
      if (when === "cached") {
        expect(await f.call()).toEqual(success);
        f.active(false);
      } else
        f.state[when] = () => {
          f.active(false);
        };
      expect(await f.call()).toEqual(denied);
      f.active(true);
      expect(await f.call()).toEqual(denied);
      expect(f.state.calls).toEqual(when === "afterFirst" ? ["idp"] : ["idp", "as"]);
      expect(f.state.dispatched).toBe(when === "cached" ? 1 : 0);
    });
  }
  for (const reason of ["directory", "revoked lease", "expired lease", "connection revoked"]) {
    it(`denies cached use following ${reason}`, async () => {
      const f = await setup();
      expect(await f.call()).toEqual(success);
      if (reason === "directory") f.state.active = false;
      if (reason === "revoked lease") f.broker.revokeLease("run", "lease");
      if (reason === "expired lease") f.state.now = 201;
      if (reason === "connection revoked") f.broker.revoke();
      expect(await f.call()).toEqual(denied);
      expect(f.state.calls).toEqual(["idp", "as"]);
    });
  }
  for (const reason of [
    "revision",
    "IdP",
    "IdP URL",
    "AS URL",
    "resource URL",
    "AS cell",
    "resource generation",
    "team",
    "resource substitution",
  ]) {
    it(`preflights ${reason} before any outbound call`, async () => {
      const f = await setup();
      if (reason === "revision") f.connection.revision = "draft-07";
      if (reason === "IdP") f.connection.idpIssuer = "https://unregistered.example";
      if (reason === "IdP URL") f.idp.endpoint.url = "http://127.0.0.1";
      if (reason === "AS URL") f.as.endpoint.url = "https://169.254.169.254/token";
      if (reason === "resource URL")
        f.connection.resource.url = f.use.resource = "https://localhost/tool";
      if (reason === "AS cell") f.as.endpoint.fence = { ...f.as.endpoint.fence, cellId: "other" };
      if (reason === "resource generation")
        f.connection.resource.fence = { ...f.connection.resource.fence, generation: 42 };
      if (reason === "team") f.use.teamId = "other";
      if (reason === "resource substitution") f.use.resource = "https://tools.example/substitute";
      expect(await f.call()).toEqual(denied);
      expect(f.state.calls).toEqual([]);
      expect(f.state.dispatched).toBe(0);
    });
  }
  it("refuses DNS resolving to private peers without opening a socket", async () => {
    const f = await setup();
    let sockets = 0;
    f.deps.transport = createOutboundTransport({
      lookup: async () => [{ address: "10.0.0.8" }],
      request: () => {
        sockets++;
        throw Error("unexpected dial");
      },
    });
    const { createIdJagBroker } = await import("../../src/id-jag/index.ts");
    const broker = createIdJagBroker(f.connection, f.deps);
    expect(await broker.use(f.use, "read")).toEqual(denied);
    expect(sockets).toBe(0);
  });
});

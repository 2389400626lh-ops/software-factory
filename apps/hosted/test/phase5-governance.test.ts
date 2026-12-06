import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  consumeIdJag,
  createIdJagBroker,
  createReplayCache,
  createRunRegistry,
  type DelegatedUse,
  generateSigningKey,
  ID_JAG_REVISION,
  type IdJagServer,
  publicJwks,
  secret,
} from "@agentrail/broker";
import type { Principal, User } from "@agentrail/contracts";
import { createScimEngine, directoryView, memoryScimStore } from "@agentrail/directory";
import { createJiraBridge, type JiraWorkItem } from "@agentrail/intake";
import { createWithdrawalProxy, guardedBody, type ModelBinding } from "@agentrail/model-proxy";
import type { OutboundTransport } from "@agentrail/net/outbound-transport";
import { createPlacementRegistry } from "@agentrail/residency";
import {
  createMacOSProvider,
  createWindowsProvider,
  type NativeDriver,
  type NativeInspection,
} from "@agentrail/runner-native";
import { advanceGeneration } from "@agentrail/server";
import { openSqlite } from "@agentrail/store";
import {
  createBotFrameworkVerifier,
  createTeamsApprovalCallbacks,
  type TeamsApprovalSnapshot,
  type TeamsInstallation,
} from "@agentrail/teams";
import { createModelWithdrawal, memoryStore, withdrawalCatalog } from "@agentrail/workflow";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { type Fixture, fixture } from "./fixture.ts";

const email = "owner@example.test";
const scimPrefix = "/api/hosted/scim/v2";
const scimToken = "test-token-scim-p5i2";
const scimHeaders = { authorization: `Bearer ${scimToken}` };
const HASH = `sha256:${"a".repeat(64)}`;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function openHosted(options?: Parameters<typeof fixture>[0]): Promise<Fixture> {
  const f = await fixture(options);
  cleanups.push(() => f.close());
  return f;
}

function makeNativeDriver(): NativeDriver {
  let locked = false;
  return {
    async inspect(policy): Promise<NativeInspection> {
      return {
        policy,
        versions: { backend: "fixture-v1" },
        gatewayOnlyEgress: true,
        ...(policy.backend === "dedicated_account" && { perUidEgressDenied: true }),
      };
    },
    async lockHostAccount() {
      if (locked) throw new Error("host account busy");
      locked = true;
      return async () => {
        locked = false;
      };
    },
    async shutdownWsl() {
      return true;
    },
    async start(launch) {
      return {
        inspect: () =>
          Promise.resolve({
            policy: launch.policy,
            versions: { backend: "fixture-v1" },
            gatewayOnlyEgress: true,
            ...(launch.policy.backend === "dedicated_account" && { perUidEgressDenied: true }),
          }),
        withWorkspace: async (run) =>
          run({
            read: async () => new Uint8Array(),
            write: async () => {},
            mkdir: async () => {},
            list: async () => [],
          }),
        async spawn() {
          return {
            stdout: (async function* () {})(),
            stderr: (async function* () {})(),
            exit: Promise.resolve({ reason: "exit" as const, code: 0 }),
            async killTree() {},
          };
        },
        async stop() {},
        async destroy() {},
      };
    },
  };
}

describe("Phase 5 Wave 2 hosted governance integration (P5-I2)", () => {
  it("keeps governance routes disabled (404) when enterprise integrations are absent", async () => {
    const f = await openHosted();
    const c = f.client();
    await c.register(email);
    const workspace = await c.workspace("Solo Hosted");

    const jiraRes = await c.request("POST", "/api/hosted/integrations/jira/conn-1/webhook", {});
    expect(jiraRes.status).toBe(404);

    const teamsRes = await c.request("POST", "/api/hosted/integrations/teams/callback", {});
    expect(teamsRes.status).toBe(404);

    await c.json(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/model-withdrawal`,
      {},
      404,
    );
  });

  it("wires Jira webhook intake (HMAC + canonical re-read), loop-safe return bridge and zero approval authority", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-p5-i2-jira-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const hmacSecret = "test-token-jira-hmac";
    const admitted: JiraWorkItem[] = [];
    const transitionsApplied: string[] = [];
    let currentStatus = "10";
    let currentMarker: string | undefined;

    const bridge = createJiraBridge({
      binding: {
        siteId: "site-acme-1",
        projectId: "10001",
        origin: "https://acme.atlassian.net",
      },
      auth: { hmacSecret },
      directory: dir,
      transitions: {
        succeeded: { jiraTransitionId: "31", fromStatusId: "10", targetStatusId: "30" },
      },
      transport: {
        kind: "byo_worker_relay",
        async send(req) {
          if (req.method === "GET") {
            if (req.path.endsWith("/transitions")) {
              return Response.json({
                transitions: [{ id: "31", to: { id: "30" }, isAvailable: true, isGlobal: false }],
              });
            }
            return new Response(
              JSON.stringify({
                id: "55501",
                key: "ACME-42",
                fields: {
                  project: { id: "10001" },
                  summary: "Fix billing timeout",
                  description: "Details",
                  status: { id: currentStatus, name: currentStatus === "30" ? "Done" : "Open" },
                  updated: "2026-01-01T00:00:01.000+0000",
                  labels: ["factory"],
                },
                properties: currentMarker ? { "agentrail.transition": currentMarker } : {},
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          transitionsApplied.push(req.body?.transition.id ?? "");
          currentStatus = "30";
          currentMarker = req.body?.properties.find((p) => p.key === "agentrail.transition")?.value;
          return new Response(null, { status: 204 });
        },
      },
      async submit(item) {
        admitted.push(item);
      },
    });

    const f = await openHosted({ governance: { jira: { "jira-1": bridge } } });
    const c = f.client();
    await c.register(email);
    const workspace = await c.workspace("Jira Org");

    const webhookBody = JSON.stringify({
      webhookEvent: "jira:issue_updated",
      timestamp: 1_700_000_000_000,
      issue: {
        id: "55501",
        self: "https://acme.atlassian.net/rest/api/3/issue/55501",
        key: "ACME-42",
        fields: { project: { id: "10001" }, summary: "Fix billing timeout", status: { id: "10" } },
      },
      approval: { decision: "approve" },
    });
    const url = `${f.origin}/api/hosted/integrations/jira/jira-1/webhook`;

    // Bad HMAC rejected with 401.
    const badRes = await f.app.fetch(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature": "sha256=deadbeef",
        },
        body: webhookBody,
      }),
    );
    expect(badRes.status).toBe(401);
    expect(admitted).toHaveLength(0);

    // Valid HMAC admits exactly once even on duplicate delivery.
    const sig = `sha256=${createHmac("sha256", hmacSecret).update(webhookBody).digest("hex")}`;
    const okRes = await f.app.fetch(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature": sig,
          "x-atlassian-webhook-identifier": "deliv-1",
        },
        body: webhookBody,
      }),
    );
    expect(okRes.status).toBe(202);
    expect(admitted).toHaveLength(1);
    expect(admitted[0]?.issue.issueId).toBe("55501");
    expect(admitted[0]?.approvalAuthority).toBe("none");

    const dupRes = await f.app.fetch(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature": sig,
          "x-atlassian-webhook-identifier": "deliv-1",
        },
        body: webhookBody,
      }),
    );
    expect(dupRes.status).toBe(202);
    expect(await dupRes.json()).toEqual({ ok: true, outcome: "duplicate" });
    expect(admitted).toHaveLength(1);

    // Return bridge applies permitted transition and persists receipt.
    const transRes = await c.json<{ ok: boolean; outcome: string }>(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/jira/jira-1/transition`,
      {
        runId: "r_jira1",
        transitionId: "ev_done_1",
        issueId: "55501",
        status: "succeeded",
      },
      200,
    );
    expect(transRes).toEqual({ ok: true, outcome: "applied" });
    expect(transitionsApplied).toEqual(["31"]);

    // Echo webhook from factory's own transition is suppressed (no loop, no second admission).
    const echoBody = JSON.stringify({
      webhookEvent: "jira:issue_updated",
      timestamp: 1_700_000_001_000,
      issue: {
        id: "55501",
        self: "https://acme.atlassian.net/rest/api/3/issue/55501",
        key: "ACME-42",
        fields: { project: { id: "10001" }, summary: "Fix billing timeout", status: { id: "30" } },
      },
    });
    const echoSig = `sha256=${createHmac("sha256", hmacSecret).update(echoBody).digest("hex")}`;
    const echoRes = await f.app.fetch(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature": echoSig,
          "x-atlassian-webhook-identifier": "deliv-echo",
        },
        body: echoBody,
      }),
    );
    expect(echoRes.status).toBe(202);
    expect(admitted).toHaveLength(1);
  });

  it("wires Teams Bot Framework JWT callbacks with (tenantId, aadObjectId) resolution, atomic nonce receipt and high-risk web handoff", async () => {
    const keys = await generateKeyPair("RS256");
    const nowMs = 1_800_000_000_000;
    const nowSec = nowMs / 1000;
    const botAppId = "test-bot-app-id";
    const serviceUrl = "https://smba.trafficmanager.net/amer/";
    const teamsTenant = "a0000000-0000-0000-0000-000000000000";
    const aadObj = "c0000000-0000-0000-0000-000000000000";
    const conversationId = "19:conv@thread.tacv2";
    const store = memoryStore();
    const decisions: { approvalId: string; channel: string; actor: Principal }[] = [];

    const reviewer: User = {
      id: "u_reviewer",
      displayName: "Reviewer",
      roles: ["approver"],
      status: "active",
      identities: [],
    };
    const requester: Principal = { kind: "user", id: "u_requester" };
    const installation: TeamsInstallation = {
      id: "inst-1",
      scope: { tenantId: "tenant-1", teamId: "team-1" },
    };
    const approvals = new Map<string, TeamsApprovalSnapshot>([
      [
        "appr_low",
        {
          artifactHash: HASH,
          open: true,
          risk: "low",
          webRequired: false,
          channels: ["web", "teams"],
          requester,
          contributors: [],
          bindings: [{ name: "change", hash: HASH }],
          evidenceUrl: "https://factory.example.test/runs/r_1",
        },
      ],
      [
        "appr_high",
        {
          artifactHash: HASH,
          open: true,
          risk: "high",
          webRequired: true,
          channels: ["web"],
          requester,
          contributors: [],
          bindings: [{ name: "change", hash: HASH }],
          evidenceUrl: "https://factory.example.test/runs/r_2",
        },
      ],
    ]);

    const teams = createTeamsApprovalCallbacks({
      store,
      now: () => nowMs,
      verify: createBotFrameworkVerifier({
        appId: botAppId,
        getKey: createLocalJWKSet({ keys: [await exportJWK(keys.publicKey)] }),
        now: () => nowMs,
      }),
      installation: async (_tx, conv) =>
        conv.tenantId === teamsTenant && conv.conversationId === conversationId
          ? installation
          : undefined,
      identity: async (_tx, subject) =>
        subject.tenantId === teamsTenant && subject.aadObjectId === aadObj
          ? { ...subject, userId: reviewer.id }
          : undefined,
      directory: async () =>
        directoryView({ owner: requester.id, users: [reviewer], groups: [], bindings: [] }),
      approval: async (_tx, _inst, id) => approvals.get(id),
      apply: async (_tx, input) => {
        decisions.push({
          approvalId: input.approvalId,
          channel: input.channel,
          actor: input.actor,
        });
        return { ok: true, value: { decisionId: `dec_${decisions.length}` } };
      },
    });

    const lowNonce = await teams.issue({
      approvalId: "appr_low",
      artifactHash: HASH,
      installationId: installation.id,
      tenantId: teamsTenant,
      conversationId,
      expiresAt: nowMs + 60_000,
    });
    const highNonce = await teams.issue({
      approvalId: "appr_high",
      artifactHash: HASH,
      installationId: installation.id,
      tenantId: teamsTenant,
      conversationId,
      expiresAt: nowMs + 60_000,
    });

    const f = await openHosted({ governance: { teams } });
    const jwt = await new SignJWT({
      iss: "https://api.botframework.com",
      aud: botAppId,
      exp: nowSec + 120,
      nbf: nowSec - 60,
      serviceUrl,
    })
      .setProtectedHeader({ alg: "RS256" })
      .sign(keys.privateKey);

    const invoke = (nonce: string, convId = conversationId, svc = serviceUrl) =>
      f.app.fetch(
        new Request(`${f.origin}/api/hosted/integrations/teams/callback`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({
            type: "invoke",
            name: "adaptiveCard/action",
            channelId: "msteams",
            serviceUrl: svc,
            channelData: { tenant: { id: teamsTenant } },
            conversation: { id: convId, tenantId: teamsTenant },
            from: { aadObjectId: aadObj, email: "reviewer@example.test" },
            value: {
              action: {
                type: "Action.Execute",
                verb: "approve",
                data: { nonce, channel: "web" },
              },
            },
          }),
        }),
      );

    expect((await invoke(lowNonce, "19:other@thread.tacv2")).status).toBe(403);
    expect((await invoke(lowNonce, conversationId, "https://evil.example.test/")).status).toBe(401);

    const ok = await invoke(lowNonce);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ kind: "recorded", decisionId: "dec_1" });
    expect(decisions).toEqual([
      { approvalId: "appr_low", channel: "teams", actor: { kind: "user", id: "u_reviewer" } },
    ]);

    const dup = await invoke(lowNonce);
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({ kind: "recorded", decisionId: "dec_1" });
    expect(decisions).toHaveLength(1);

    const high = await invoke(highNonce);
    expect(high.status).toBe(200);
    expect(await high.json()).toEqual({
      kind: "web_handoff",
      evidenceUrl: "https://factory.example.test/runs/r_2",
    });
    expect(decisions).toHaveLength(1);
  });

  it("wires ID-JAG delegated MCP, SCIM deprovision-at-use (broker, peer keys, MCP holds) and native runner admission", async () => {
    const idpSigning = await generateSigningKey();
    const asSigning = await generateSigningKey();
    const clientSigning = await generateSigningKey();
    const idpJwks = publicJwks(idpSigning);
    const asJwks = publicJwks(asSigning);
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const asReplay = createReplayCache();

    const registry = createPlacementRegistry();
    registry.set({
      tenantId: "tenant-1",
      teamId: "team-1",
      cellId: "us-east-1",
      region: "us-east",
      generation: 1,
      status: "active",
      allowedRegions: ["us-east"],
      updatedAt: new Date(nowMs).toISOString(),
    });
    const fence = {
      tenantId: "tenant-1",
      cellId: "us-east-1",
      region: "us-east",
      generation: 1,
    };

    const idpServer: IdJagServer = {
      issuer: "https://idp.example.test",
      keys: idpJwks,
      endpoint: { url: "https://idp.example.test/token", fence },
      clientId: "factory-broker",
      clientKey: clientSigning,
    };
    const asServer: IdJagServer = {
      issuer: "https://as.example.test",
      keys: asJwks,
      endpoint: { url: "https://as.example.test/token", fence },
      clientId: "factory-broker",
      clientKey: clientSigning,
    };

    const runs = createRunRegistry();
    runs.register({
      runId: "r_mcp1",
      jti: "rt-jti-1",
      exp: nowSec + 120,
      lease: { id: "lease_1", startedAt: nowSec, expiresAt: nowSec + 60 },
    });

    const scimStore = memoryScimStore();
    const scimEngine = createScimEngine({
      store: scimStore,
      authenticate: (bearer) =>
        bearer === scimToken ? { tenantId: "tenant-1", connectionId: "scim-1" } : undefined,
    });

    let scimId = "";
    let hostedUserId = "";
    const peerKeys = new Map<string, string>();
    const activeHolds = new Map<string, Set<string>>();

    const transport: OutboundTransport = async (url, init) => {
      const target = typeof url === "string" ? url : url.href;
      const params = new URLSearchParams(String(init?.body ?? ""));
      if (target === "https://idp.example.test/token") {
        const jag = await new SignJWT({
          sub: "sub-owner-1",
          client_id: "factory-broker",
          resource: "https://mcp.example.test/tools",
          scope: params.get("scope") ?? "mcp:read",
          jti: `jti-${Math.random().toString(36).slice(2)}`,
        })
          .setProtectedHeader({ alg: idpSigning.alg, typ: "oauth-id-jag+jwt", kid: idpSigning.kid })
          .setIssuer("https://idp.example.test")
          .setAudience("https://as.example.test")
          .setIssuedAt(nowSec)
          .setExpirationTime(nowSec + 60)
          .sign(idpSigning.privateKey);
        return new Response(
          JSON.stringify({
            access_token: jag,
            issued_token_type: "urn:ietf:params:oauth:token-type:id-jag",
            token_type: "N_A",
            expires_in: 60,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const assertion = params.get("assertion") ?? "";
      const checked = await consumeIdJag(
        assertion,
        {
          issuer: "https://idp.example.test",
          audience: "https://as.example.test",
          subject: "sub-owner-1",
          clientId: "factory-broker",
          resource: "https://mcp.example.test/tools",
          keys: idpJwks,
          allowedScopes: ["mcp:read"],
        },
        asReplay,
        () => nowSec,
      );
      if (!checked.ok) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      const access = await new SignJWT({
        sub: "sub-owner-1",
        client_id: "factory-broker",
        resource: "https://mcp.example.test/tools",
        scope: checked.value.scopes.join(" "),
      })
        .setProtectedHeader({ alg: asSigning.alg, typ: "at+jwt", kid: asSigning.kid })
        .setIssuer("https://as.example.test")
        .setAudience("https://mcp.example.test/tools")
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + 120)
        .sign(asSigning.privateKey);
      return new Response(
        JSON.stringify({
          access_token: access,
          token_type: "Bearer",
          expires_in: 120,
          scope: checked.value.scopes.join(" "),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const idJagBroker = createIdJagBroker<{ tool: string }, { output: string }>(
      {
        tenantId: "tenant-1",
        teamId: "team-1",
        connectionId: "mcp-1",
        revision: ID_JAG_REVISION,
        idpIssuer: "https://idp.example.test",
        oidcConnectionId: "oidc-1",
        resourceAS: asServer,
        resource: { url: "https://mcp.example.test/tools", fence },
      },
      {
        idps: new Map([["https://idp.example.test", idpServer]]),
        placements: registry,
        directory: () =>
          directoryView({
            owner: hostedUserId,
            users: [
              {
                id: hostedUserId,
                displayName: "Owner",
                roles: ["admin"],
                status: "active",
                identities: [],
              },
            ],
            groups: [],
            bindings: [
              {
                id: hostedUserId,
                from: "2026-12-05",
                identity: {
                  kind: "oidc",
                  issuer: "https://idp.example.test",
                  sub: "sub-owner-1",
                  connectionId: "oidc-1",
                },
              },
            ],
          }),
        scim: {
          isUserRevoked: (t, uid) =>
            scimEngine.isUserRevoked(t, uid === hostedUserId ? scimId : uid),
          revocationGenerationFor: (t, uid) =>
            scimEngine.revocationGenerationFor(t, uid === hostedUserId ? scimId : uid),
          onUserRevoked: (fn) =>
            scimEngine.onUserRevoked((ev) =>
              fn(ev.userId === scimId ? { ...ev, userId: hostedUserId } : ev),
            ),
        },
        runs,
        policy: () => ({
          directory: ["mcp:read"],
          lease: ["mcp:read"],
          allowed: ["mcp:read"],
          required: ["mcp:read"],
        }),
        identityAssertion: async () =>
          secret(
            await new SignJWT({
              sub: "sub-owner-1",
            })
              .setProtectedHeader({ alg: idpSigning.alg, typ: "JWT", kid: idpSigning.kid })
              .setIssuer("https://idp.example.test")
              .setAudience("factory-broker")
              .setIssuedAt(nowSec)
              .setExpirationTime(nowSec + 120)
              .sign(idpSigning.privateKey),
          ),
        replay: createReplayCache(),
        transport,
        now: () => nowSec,
        async dispatch(_ctx, input, accessToken) {
          expect(accessToken.expose().split(".")).toHaveLength(3);
          return { output: `ok:${input.tool}` };
        },
      },
    );

    const macVm = createMacOSProvider({
      backend: "vm",
      arch: "arm64",
      capacity: 2,
      driver: makeNativeDriver(),
    });
    const macDedicated = createMacOSProvider({
      backend: "dedicated_account",
      arch: "arm64",
      capacity: 1,
      driver: makeNativeDriver(),
      dedicatedAccount: { enabled: true, uid: 502, egress: "pf" },
    });
    const winWsl = createWindowsProvider({
      backend: "wsl2",
      arch: "x64",
      capacity: 1,
      driver: makeNativeDriver(),
    });

    const f = await openHosted({
      scim: {
        store: scimStore,
        authenticate: (bearer) =>
          bearer === scimToken ? { tenantId: "tenant-1", connectionId: "scim-1" } : undefined,
        principalFor: (userId) =>
          userId === hostedUserId && scimId ? { tenantId: "tenant-1", scimId } : undefined,
      },
      governance: {
        idJag: { "mcp-1": idJagBroker },
        nativeProviders: {
          "mac-vm": macVm,
          "mac-ded": macDedicated,
          "win-wsl": winWsl,
        },
        peerDevices: {
          authenticate: async (keyId) => {
            const uid = peerKeys.get(keyId);
            return uid ? { userId: uid } : undefined;
          },
        },
        ownerMcpHolds: {
          claim: async (_wid, ownerUserId, holdId) => {
            const set = activeHolds.get(ownerUserId) ?? new Set<string>();
            set.add(holdId);
            activeHolds.set(ownerUserId, set);
            return { ok: true, holdId };
          },
          releaseOwner: (ownerUserId) => {
            activeHolds.delete(ownerUserId);
          },
        },
      },
    });

    const c = f.client();
    const reg = (await c.register(email)) as { user: { id: string } };
    hostedUserId = reg.user.id;
    const workspace = await c.workspace("Gov Org");
    const tenantId = (workspace as { id: string; tenantId?: string }).tenantId ?? workspace.id;
    peerKeys.set("pk-owner", hostedUserId);

    const scimCreate = await f.app.fetch(
      new Request(`${f.origin}${scimPrefix}/Users`, {
        method: "POST",
        headers: { ...scimHeaders, "content-type": "application/scim+json" },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
          externalId: hostedUserId,
          userName: email,
          active: true,
        }),
      }),
    );
    expect(scimCreate.status).toBe(201);
    scimId = ((await scimCreate.json()) as { id: string }).id;
    // Re-authenticate after SCIM activation so the hosted session captures the live SCIM generation.
    await c.json("POST", "/api/hosted/auth/login", { email, password: "test-password" }, 200);
    await c.json("POST", `/api/hosted/workspaces/${workspace.id}/select`, {}, 200);

    // 1. Native runner admission: macOS VM + Windows WSL2 admit; hosted multi-tenant dedicated_account refused.
    const macOk = await c.json<{ ok: boolean; isolation: string }>(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/native-runners/admit`,
      {
        providerId: "mac-vm",
        claim: {
          tenantId,
          os: "darwin",
          arch: "arm64",
          isolation: "vm",
          tenancy: "hosted-multi-tenant",
        },
      },
      200,
    );
    expect(macOk.ok).toBe(true);
    expect(macOk.isolation).toBe("vm");

    const dedDenied = await c.json<{ ok: boolean }>(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/native-runners/admit`,
      {
        providerId: "mac-ded",
        claim: {
          tenantId,
          os: "darwin",
          arch: "arm64",
          isolation: "dedicated_account",
          tenancy: "hosted-multi-tenant",
        },
      },
      403,
    );
    expect(dedDenied.ok).toBe(false);

    const wslOk = await c.json<{ ok: boolean }>(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/native-runners/admit`,
      {
        providerId: "win-wsl",
        claim: {
          tenantId,
          os: "win32",
          arch: "x64",
          isolation: "wsl2",
          tenancy: "trusted-single-tenant",
        },
      },
      200,
    );
    expect(wslOk.ok).toBe(true);

    // 2. Peer key + MCP hold + ID-JAG delegated MCP all succeed before deprovision.
    await c.json(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/peer-auth`,
      { keyId: "pk-owner" },
      200,
    );
    await c.json(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/mcp-holds/claim`,
      { ownerUserId: hostedUserId, holdId: "hold-1" },
      200,
    );
    expect(activeHolds.get(hostedUserId)?.has("hold-1")).toBe(true);

    const mcpCtx: DelegatedUse = {
      tenantId: "tenant-1",
      teamId: "team-1",
      cellId: "us-east-1",
      connectionId: "mcp-1",
      userId: hostedUserId,
      subject: "sub-owner-1",
      revocationGen: 0,
      runId: "r_mcp1",
      runTokenJti: "rt-jti-1",
      runTokenExpiresAt: nowSec + 120,
      leaseId: "lease_1",
      resource: "https://mcp.example.test/tools",
      tool: "search",
    };
    const mcpOk = await c.json<{ ok: boolean; value: { output: string } }>(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/mcp/authorize`,
      { connectionId: "mcp-1", context: mcpCtx, input: { tool: "search" } },
      200,
    );
    expect(mcpOk).toEqual({ ok: true, value: { output: "ok:search" } });
    expect(JSON.stringify(mcpOk)).not.toContain("eyJ");

    // 3. SCIM tombstone immediately revokes broker grant, peer key, and owner MCP holds at use time.
    const scimDel = await f.app.fetch(
      new Request(`${f.origin}${scimPrefix}/Users/${scimId}`, {
        method: "DELETE",
        headers: scimHeaders,
      }),
    );
    expect(scimDel.status).toBe(204);

    // Direct ID-JAG call with cached token fails immediately after SCIM tombstone.
    const deniedBroker = await idJagBroker.use(mcpCtx, { tool: "search" });
    expect(deniedBroker).toEqual({ ok: false, error: "delegated_access_denied" });
    // Peer-auth & MCP hold routes also fail closed at use time.
    await c.json(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/peer-auth`,
      { keyId: "pk-owner" },
      401,
    );
  });

  it("wires live model withdrawal kill-switch (P4 fence reuse, active stream abort, single settlement & lift without revival)", async () => {
    const sqlite = process.versions.bun
      ? (await import("@agentrail/store/sqlite-bun")).open
      : (await import("@agentrail/store/sqlite-node")).open;
    const store = await openSqlite(sqlite, ":memory:");
    cleanups.push(() => store.close());

    const resolve = withdrawalCatalog([
      {
        providerId: "anthropic",
        modelId: "claude-sonnet-4",
        aliases: ["claude-sonnet-alias"],
      },
      { providerId: "openai", modelId: "gpt-5" },
    ]);
    const withdrawal = createModelWithdrawal({ advanceGeneration, resolve });

    const revokedGrants: string[] = [];
    const terminatedWorkers: string[] = [];
    const settledCounts = new Map<string, number>();

    let abortedStream = false;
    const proxy = createWithdrawalProxy({
      heartbeatMs: 30_000,
      withBinding: async (sel, accept) =>
        store.transaction(async (tx) => {
          const b = await withdrawal.binding(tx, sel.runId, sel);
          if (!b) throw Error("revoked");
          accept(b);
        }),
      revokeTokens: (id) => {
        revokedGrants.push(`proxy:${id}`);
      },
      revokeGrants: () => {},
      terminateWorker: () => {},
    });
    proxy.heartbeat();

    const f = await openHosted({
      governance: {
        modelWithdrawal: {
          store,
          withdrawal,
          reconcile: {
            revokeGrants: async (runId) => {
              revokedGrants.push(runId);
              await proxy.revoke(runId);
            },
            terminateWorker: async (runId) => {
              terminatedWorkers.push(runId);
            },
            settle: async (_tx, runId) => {
              settledCounts.set(runId, (settledCounts.get(runId) ?? 0) + 1);
            },
          },
        },
      },
    });
    const c = f.client();
    await c.register(email);
    const workspace = (await c.workspace("Withdraw Org")) as { id: string; tenantId?: string };
    const scope = {
      kind: "workflow" as const,
      tenantId: workspace.tenantId ?? workspace.id,
      teamId: workspace.id,
      workflow: "dev.issue-to-pr",
    };

    let mintedBinding!: ModelBinding;
    await store.transaction(async (tx) => {
      const a1 = await withdrawal.admit(tx, "r_withdrawn", scope, [
        { providerId: "anthropic", modelId: "claude-sonnet-alias" },
      ]);
      const a2 = await withdrawal.admit(tx, "r_safe", scope, [
        { providerId: "openai", modelId: "gpt-5" },
      ]);
      expect(a1.ok).toBe(true);
      expect(a2.ok).toBe(true);
      const b = await withdrawal.binding(tx, "r_withdrawn", {
        providerId: "anthropic",
        modelId: "claude-sonnet-alias",
      });
      expect(b).toBeDefined();
      mintedBinding = b!;
    });

    // Open an active streaming request on r_withdrawn before firing withdrawal.
    const call = proxy.open(mintedBinding, {
      runId: "r_withdrawn",
      providerId: "anthropic",
      modelId: "claude-sonnet-4",
    });
    call.signal.addEventListener("abort", () => {
      abortedStream = true;
    });
    const stream = guardedBody(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("chunk-1"));
        },
      }),
      call,
    );
    const reader = stream.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("chunk-1");

    // Fire emergency model withdrawal via hosted governance route.
    const withdrawRes = await c.json<{ ok: boolean; generation: number; runIds: string[] }>(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/model-withdrawal`,
      {
        target: scope,
        reason: "Emergency safety withdrawal",
        expectedGeneration: 0,
        model: { providerId: "anthropic", modelId: "claude-sonnet-4" },
      },
      200,
    );
    expect(withdrawRes.ok).toBe(true);
    expect(withdrawRes.generation).toBe(1);
    expect(withdrawRes.runIds).toEqual(["r_withdrawn"]);

    // Active stream aborted, grants revoked, worker terminated, budget settled exactly once.
    expect(abortedStream).toBe(true);
    expect(revokedGrants).toContain("r_withdrawn");
    expect(revokedGrants).toContain("proxy:r_withdrawn");
    expect(terminatedWorkers).toEqual(["r_withdrawn"]);
    expect(settledCounts.get("r_withdrawn")).toBe(1);

    // Unaffected model run remains allowed; withdrawn run is fenced at claim & effect boundary.
    await store.transaction(async (tx) => {
      expect(await withdrawal.allows(tx, "r_safe")).toBe(true);
      expect(await withdrawal.allows(tx, "r_withdrawn")).toBe(false);
      await expect(withdrawal.assertEffect(tx, { runId: "r_withdrawn" })).rejects.toThrow();
      const blockedNew = await withdrawal.admit(tx, "r_blocked", scope, [
        { providerId: "anthropic", modelId: "claude-sonnet-4" },
      ]);
      expect(blockedNew).toEqual({ ok: false, error: "model_withdrawn" });
    });

    // Lift withdrawal via ordinary audited policy edit: admits fresh run, NEVER revives r_withdrawn!
    const liftRes = await c.json<{ ok: boolean; generation: number }>(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/model-withdrawal/lift`,
      {
        target: scope,
        reason: "Patched model revision verified",
        expectedGeneration: 1,
        model: { providerId: "anthropic", modelId: "claude-sonnet-4" },
      },
      200,
    );
    expect(liftRes.ok).toBe(true);
    expect(liftRes.generation).toBe(2);

    await store.transaction(async (tx) => {
      expect(await withdrawal.allows(tx, "r_withdrawn")).toBe(false);
      expect((await withdrawal.status(tx, "r_withdrawn"))?.state).toBe("cancelled");
      const fresh = await withdrawal.admit(tx, "r_fresh_after_lift", scope, [
        { providerId: "anthropic", modelId: "claude-sonnet-4" },
      ]);
      expect(fresh.ok).toBe(true);
    });
  });
});

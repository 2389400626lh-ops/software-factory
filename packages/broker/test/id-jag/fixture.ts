import { createScimEngine, directoryView, memoryScimStore } from "@agentrail/directory";
import { createPlacementRegistry } from "@agentrail/residency";
import { exportJWK, generateKeyPair, type JWTPayload, jwtVerify, SignJWT } from "jose";
import { authenticateClient, createReplayCache } from "../../src/client-auth.ts";
import {
  consumeIdJag,
  createIdJagBroker,
  type DelegatedUse,
  ID_JAG_REVISION,
  type IdJagDependencies,
  type IdJagServer,
} from "../../src/id-jag/index.ts";
import { ID_JAG_TYPE, JWT_BEARER_GRANT } from "../../src/id-jag/profile.ts";
import { generateSigningKey, keyResolver, publicJwks } from "../../src/keys.ts";
import { TOKEN_EXCHANGE_GRANT } from "../../src/oauth.ts";
import { createRunRegistry } from "../../src/runs.ts";
import { secret } from "../../src/secret.ts";

async function signer(alg: string) {
  const key = await generateKeyPair(alg);
  return {
    keys: { keys: [await exportJWK(key.publicKey)] },
    sign: (typ: string, payload: JWTPayload) =>
      new SignJWT(payload).setProtectedHeader({ alg, typ }).sign(key.privateKey),
  };
}
const keys = Promise.all([
  signer("RS256"),
  signer("Ed25519"),
  generateSigningKey(),
  generateSigningKey(),
] as const);
export async function setup() {
  const [issuer, resourceSigner, firstClientKey, secondClientKey] = await keys;
  const fence = { tenantId: "org", cellId: "cell", region: "us", generation: 1 };
  const placement = createPlacementRegistry();
  placement.set({
    ...fence,
    teamId: "team",
    status: "active",
    updatedAt: "2026-12-05",
    allowedRegions: ["us"],
  });
  function server(
    name: string,
    signer: typeof issuer,
    clientKey: typeof firstClientKey,
  ): IdJagServer {
    const url = `https://${name}.example`;
    return {
      issuer: url,
      keys: signer.keys,
      endpoint: { url: `${url}/token`, fence },
      clientId: `${name}-client`,
      clientKey,
    };
  }
  const idp = server("idp", issuer, firstClientKey);
  const as = server("as", resourceSigner, secondClientKey);
  const resource = { url: "https://tools.example/mcp", fence };
  const connection = {
    tenantId: "org",
    teamId: "team",
    connectionId: "tools",
    oidcConnectionId: "sso",
    idpIssuer: idp.issuer,
    resourceAS: as,
    revision: ID_JAG_REVISION,
    resource,
  };
  const scim = createScimEngine({
    authenticate: () => ({ tenantId: "org", connectionId: "scim" }),
    store: memoryScimStore(),
  });
  const record = scim.handle("test-token-scim", {
    method: "POST",
    collection: "Users",
    body: { externalId: "tester", userName: "tester" },
  }).body;
  if (!record || !("id" in record)) throw Error("SCIM setup");
  const userId = record.id;
  const use: DelegatedUse = {
    tenantId: "org",
    teamId: "team",
    connectionId: "tools",
    cellId: "cell",
    userId,
    subject: "stable-sub",
    revocationGen: 0,
    runId: "run",
    runTokenJti: "run-jti",
    runTokenExpiresAt: 150,
    leaseId: "lease",
    resource: resource.url,
    tool: "read",
  };
  const active = (value: boolean) =>
    scim.handle("test-token-scim", {
      method: "PATCH",
      collection: "Users",
      id: userId,
      body: {
        schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
        Operations: [{ op: "replace", path: "active", value }],
      },
    });
  const runs = createRunRegistry();
  runs.register({
    runId: "run",
    jti: "run-jti",
    exp: 150,
    lease: { id: "lease", startedAt: 100, expiresAt: 200 },
  });
  const state = {
    calls: [] as string[],
    dispatched: 0,
    now: 101,
    active: true,
    identity: {} as JWTPayload,
    grant: {} as JWTPayload,
    access: {} as JWTPayload,
    wrongSigner: false,
    typ: "oauth-id-jag+jwt",
    afterFirst: () => {},
    afterSecond: () => {},
    jti: "1",
    allowed: ["read", "write"],
    directory: ["read", "write"],
    lease: ["read", "write"],
  };
  const clock = () => state.now;
  const clientReplay = createReplayCache();
  const asReplay = createReplayCache();
  let lastGrant = "";
  const binding = {
    issuer: idp.issuer,
    audience: as.issuer,
    subject: use.subject,
    resource: resource.url,
    clientId: as.clientId,
    keys: issuer.keys,
    allowedScopes: ["read", "write"],
  };
  const redeemAgain = () => consumeIdJag(lastGrant, binding, asReplay, clock);
  const fail = () => new Response("test-token-upstream-error", { status: 400 });
  const deps: IdJagDependencies<string, string> = {
    idps: new Map([[idp.issuer, idp]]),
    placements: placement,
    scim,
    runs,
    replay: createReplayCache(),
    now: clock,
    directory: () =>
      directoryView({
        owner: userId,
        groups: [],
        users: [
          {
            id: userId,
            status: state.active ? "active" : "deactivated",
            roles: ["viewer"],
            identities: [],
          },
        ],
        defaultRole: "viewer",
        bindings: [
          {
            id: userId,
            from: "2026-12-05",
            identity: { kind: "oidc", issuer: idp.issuer, sub: use.subject, connectionId: "sso" },
          },
        ],
      }),
    policy: (u) => ({
      allowed: state.allowed,
      directory: state.directory,
      lease: state.lease,
      required: [u.tool],
    }),
    identityAssertion: async () =>
      secret(
        await issuer.sign("JWT", {
          iss: idp.issuer,
          aud: idp.clientId,
          sub: use.subject,
          iat: 100,
          exp: 200,
          ...state.identity,
        }),
      ),
    dispatch: async (_use, input, access) => {
      if (access.expose().split(".").length !== 3) throw Error("missing access token");
      state.dispatched++;
      return input;
    },
    transport: async (url, init) => {
      const isIdp = url.href === idp.endpoint.url;
      const provider = isIdp ? idp : as;
      state.calls.push(isIdp ? "idp" : "as");
      const form = new URLSearchParams(String(init.body));
      const clients = new Map([
        [
          provider.clientId,
          {
            clientId: provider.clientId,
            keys: keyResolver({ jwks: publicJwks(provider.clientKey) }),
          },
        ],
      ]);
      const auth = await authenticateClient(form, {
        clients,
        replay: clientReplay,
        audiences: [provider.endpoint.url],
        now: clock(),
      });
      if (!auth.ok || provider.endpoint.url !== url.href || form.get("resource") !== resource.url)
        return fail();
      if (isIdp) {
        if (
          form.get("grant_type") !== TOKEN_EXCHANGE_GRANT ||
          form.get("requested_token_type") !== ID_JAG_TYPE ||
          form.get("audience") !== as.issuer ||
          form.get("subject_token_type") !== "urn:ietf:params:oauth:token-type:id_token" ||
          !form.get("subject_token")
        )
          return fail();
        await jwtVerify(form.get("subject_token") ?? "", keyResolver({ jwks: issuer.keys }), {
          issuer: idp.issuer,
          audience: auth.value.clientId,
          subject: use.subject,
          algorithms: ["RS256"],
          currentDate: new Date(clock() * 1000),
        });
        const payload = {
          iss: idp.issuer,
          aud: as.issuer,
          client_id: as.clientId,
          sub: use.subject,
          iat: 100,
          exp: 180,
          jti: state.jti,
          resource: resource.url,
          scope: form.get("scope"),
          ...state.grant,
        };
        lastGrant = await (state.wrongSigner ? resourceSigner : issuer).sign(state.typ, payload);
        state.afterFirst();
        return Response.json({
          issued_token_type: ID_JAG_TYPE,
          access_token: lastGrant,
          token_type: "N_A",
          scope: payload.scope,
        });
      }
      if (form.get("grant_type") !== JWT_BEARER_GRANT) return fail();
      const grant = await consumeIdJag(
        form.get("assertion") ?? "",
        { ...binding, clientId: auth.value.clientId },
        asReplay,
        clock,
      );
      if (!grant.ok || form.get("scope") !== grant.value.scopes.join(" ")) return fail();
      const payload = {
        iss: as.issuer,
        aud: resource.url,
        client_id: as.clientId,
        sub: use.subject,
        iat: 100,
        exp: 180,
        scope: grant.value.scopes.join(" "),
        ...state.access,
      };
      state.afterSecond();
      return Response.json({
        token_type: "Bearer",
        access_token: await resourceSigner.sign("at+jwt", payload),
        scope: payload.scope,
      });
    },
  };
  const broker = createIdJagBroker(connection, deps);
  return {
    state,
    connection,
    as,
    idp,
    deps,
    broker,
    active,
    use,
    runs,
    redeemAgain,
    call: (changes?: Partial<DelegatedUse>) => broker.use({ ...use, ...changes }, "tool result"),
  };
}

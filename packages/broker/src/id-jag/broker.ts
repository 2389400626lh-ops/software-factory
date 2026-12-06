import { createHash } from "node:crypto";
import { allowedOutboundUrl } from "@agentrail/net/outbound";
import { outboundTransport } from "@agentrail/net/outbound-transport";
import { guardSinkCall } from "@agentrail/residency";
import { signClientAssertion } from "../client-auth.ts";
import { CLIENT_ASSERTION_TYPE, TOKEN_EXCHANGE_GRANT } from "../oauth.ts";
import { field, object } from "../oauth-discovery.ts";
import { err, ok, type Result } from "../result.ts";
import { type Secret, secret } from "../secret.ts";
import type {
  DelegatedUse,
  IdJagConnection,
  IdJagDependencies,
  IdJagEndpoint,
  IdJagServer,
} from "./contract.ts";
import {
  consumeIdJag,
  ID_JAG_REVISION,
  ID_JAG_TYPE,
  insist,
  JWT_BEARER_GRANT,
  scopes,
  subset,
  verifyBound,
} from "./profile.ts";

interface Token {
  access: Secret;
  expiresAt: number;
  granted: string[];
}
interface Cached extends Token {
  user: string;
  subject: string;
  run: string;
  lease: string;
}

function cacheKey(u: DelegatedUse, allowed: readonly string[]) {
  const digest = createHash("sha256").update(JSON.stringify(allowed)).digest("hex");
  return JSON.stringify([
    u.tenantId,
    u.teamId,
    u.cellId,
    u.connectionId,
    u.userId,
    u.revocationGen,
    u.runId,
    u.leaseId,
    u.resource,
    digest,
  ]);
}

/** One instance per immutable, trusted connection registration. Retire it on reconfiguration. */
export function createIdJagBroker<I, O>(
  connection: IdJagConnection,
  deps: IdJagDependencies<I, O>,
) {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const transport = deps.transport ?? outboundTransport;
  const cache = new Map<string, Cached>();
  let revoked = false;
  function invalidate(test: (entry: Cached) => boolean) {
    for (const [key, entry] of cache) if (test(entry)) cache.delete(key);
  }
  const unsubscribe = deps.scim.onUserRevoked((event) => {
    if (event.tenantId === connection.tenantId) invalidate((entry) => entry.user === event.userId);
  });

  function live(u: DelegatedUse) {
    insist(
      !revoked &&
        connection.revision === ID_JAG_REVISION &&
        connection.connectionId === u.connectionId &&
        connection.tenantId === u.tenantId &&
        connection.teamId === u.teamId &&
        connection.resource.url === u.resource,
    );
    const dir = deps.directory(u);
    const principal = dir.resolve({
      kind: "oidc",
      issuer: connection.idpIssuer,
      connectionId: connection.oidcConnectionId,
      sub: u.subject,
    });
    if (
      !(
        principal.kind === "user" &&
        principal.id === u.userId &&
        dir.user(u.userId)?.status === "active" &&
        !deps.scim.isUserRevoked(u.tenantId, u.userId) &&
        Number.isSafeInteger(u.revocationGen) &&
        u.revocationGen >= 0 &&
        deps.scim.revocationGenerationFor(u.tenantId, u.userId) === u.revocationGen
      )
    ) {
      invalidate((entry) => entry.user === u.userId);
      insist(false);
    }
    const deadline = deps.runs.leaseDeadline(u.runId, u.leaseId);
    if (
      !(
        deadline > now() &&
        u.runTokenExpiresAt > now() &&
        deps.runs.status(u.runId, u.runTokenJti, u.leaseId, u.runTokenExpiresAt) === "active"
      )
    ) {
      invalidate((entry) => entry.run === u.runId && entry.lease === u.leaseId);
      insist(false);
    }
    const policy = deps.policy(u);
    insist(policy && policy.required.length > 0);
    const allowed = [
      ...new Set(
        policy.allowed.filter((s) => policy.directory.includes(s) && policy.lease.includes(s)),
      ),
    ].sort();
    insist(
      subset(policy.required, allowed) &&
        allowed.every((s) => scopes(s).length === 1 && !s.includes(" ")),
    );
    return { allowed, required: policy.required, deadline };
  }

  async function fenced<T>(u: DelegatedUse, endpoint: IdJagEndpoint, call: () => T | Promise<T>) {
    insist(endpoint.fence.cellId === u.cellId && allowedOutboundUrl(new URL(endpoint.url)));
    const result = await guardSinkCall(
      deps.placements,
      u,
      { sink: "mcp_upstream", fence: endpoint.fence },
      call,
    );
    insist(result.ok);
    return result.value;
  }

  async function post(
    u: DelegatedUse,
    server: IdJagServer,
    form: URLSearchParams,
    granted: string[],
    expiry: number,
  ) {
    const endpoint = server.endpoint.url;
    form.set("client_id", server.clientId);
    form.set("client_assertion_type", CLIENT_ASSERTION_TYPE);
    form.set(
      "client_assertion",
      await signClientAssertion(server.clientKey, {
        clientId: server.clientId,
        audience: endpoint,
        now: now(),
      }),
    );
    const res = await fenced(u, server.endpoint, () => {
      const state = live(u);
      insist(expiry > now() && subset(granted, state.allowed) && subset(state.required, granted));
      return transport(new URL(endpoint), { method: "POST", body: form, redirect: "error" });
    });
    if (!res.ok) {
      await res.body?.cancel();
      insist(false);
    }
    const fields = await object(res);
    insist(fields.authorization_details === undefined);
    return fields;
  }

  async function exchange(u: DelegatedUse, idp: IdJagServer, allowed: string[]): Promise<Token> {
    const as = connection.resourceAS;
    const identity = await deps.identityAssertion(u);
    const issuerBinding = { issuer: idp.issuer, keys: idp.keys, subject: u.subject };
    const id = await verifyBound(
      identity.expose(),
      { ...issuerBinding, audience: idp.clientId },
      "identity",
      now(),
    );
    insist(id.payload.azp === undefined || id.payload.azp === idp.clientId);
    const first = await post(
      u,
      idp,
      new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        requested_token_type: ID_JAG_TYPE,
        subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
        subject_token: identity.expose(),
        audience: as.issuer,
        resource: u.resource,
        scope: allowed.join(" "),
      }),
      allowed,
      id.exp,
    );
    insist(first.issued_token_type === ID_JAG_TYPE && first.token_type === "N_A");
    const assertion = field(first.access_token);
    const grant = await consumeIdJag(
      assertion,
      {
        ...issuerBinding,
        audience: as.issuer,
        clientId: as.clientId,
        resource: u.resource,
        allowedScopes: allowed,
      },
      deps.replay,
      now,
    );
    insist(grant.ok);
    const granted = grant.value.scopes;
    const declared = first.scope === undefined ? allowed : scopes(first.scope);
    insist(subset(declared, granted) && subset(granted, declared));
    const second = await post(
      u,
      as,
      new URLSearchParams({
        grant_type: JWT_BEARER_GRANT,
        assertion,
        scope: granted.join(" "),
        resource: u.resource,
      }),
      granted,
      grant.value.expiresAt,
    );
    insist(typeof second.token_type === "string" && second.token_type.toLowerCase() === "bearer");
    const access = secret(field(second.access_token));
    // Only signed access tokens for the registered resource are supported.
    const verified = await verifyBound(
      access.expose(),
      { issuer: as.issuer, keys: as.keys, subject: u.subject, audience: u.resource },
      "at+jwt",
      now(),
    );
    const actual = scopes(verified.payload.scope);
    const reported = second.scope === undefined ? granted : scopes(second.scope);
    insist(
      verified.payload.client_id === as.clientId &&
        (verified.payload.resource === undefined || verified.payload.resource === u.resource) &&
        subset(actual, granted) &&
        subset(actual, reported) &&
        subset(reported, actual),
    );
    const ttl = second.expires_in;
    insist(ttl === undefined || (typeof ttl === "number" && Number.isSafeInteger(ttl) && ttl > 0));
    return {
      access,
      granted: actual,
      expiresAt: Math.min(verified.exp, ttl === undefined ? verified.exp : now() + ttl),
    };
  }

  return {
    /** Call on lease loss for eager eviction. Registry status is also checked on every use. */
    revokeLease(runId: string, leaseId: string) {
      deps.runs.revokeLease(runId, leaseId);
      invalidate((entry) => entry.run === runId && entry.lease === leaseId);
    },
    revoke() {
      revoked = true;
      cache.clear();
      unsubscribe();
    },
    async use(context: DelegatedUse, input: I): Promise<Result<O, "delegated_access_denied">> {
      const u = Object.freeze({ ...context });
      try {
        const idp = deps.idps.get(connection.idpIssuer);
        insist(idp && idp.issuer === connection.idpIssuer);
        const { allowed } = live(u);
        // Preflight *all* destinations before sending even the first identity assertion.
        for (const endpoint of [idp.endpoint, connection.resourceAS.endpoint, connection.resource])
          await fenced(u, endpoint, () => undefined);
        const key = cacheKey(u, allowed);
        const cached = cache.get(key);
        const token =
          cached && cached.subject === u.subject && cached.expiresAt > now()
            ? cached
            : await exchange(u, idp, allowed);
        return ok(
          await fenced(u, connection.resource, () => {
            const state = live(u);
            insist(
              token.expiresAt > now() &&
                subset(token.granted, state.allowed) &&
                subset(state.required, token.granted),
            );
            if (token !== cached) {
              // Bound memory even if lease-end notifications are delayed.
              if (cache.size >= 4096) cache.delete(cache.keys().next().value ?? "");
              cache.set(key, {
                ...token,
                expiresAt: Math.min(state.deadline, token.expiresAt),
                user: u.userId,
                subject: u.subject,
                run: u.runId,
                lease: u.leaseId,
              });
            }
            return deps.dispatch(u, input, token.access);
          }),
        );
      } catch {
        return err("delegated_access_denied");
      }
    },
  };
}

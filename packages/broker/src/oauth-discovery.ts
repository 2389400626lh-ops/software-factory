import { allowedOutboundUrl } from "../../net/src/outbound.ts";
import { assertPublicOnly, publicJwks, type SigningKey } from "./keys.ts";

import { parseScope } from "./oauth.ts";

export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const REDIRECT = "http://127.0.0.1/oauth/callback";

export class ConnectFailure extends Error {}
export function fail(message: string): never {
  throw new ConnectFailure(message);
}

export function field(value: unknown): string {
  if (typeof value !== "string" || !value || /[^\x21-\x7e]/u.test(value))
    fail("Invalid authorization server response");
  return value;
}

export interface Provider {
  /** Trusted coordinator configuration, never URLs supplied by the command. */
  resource: string;
  issuer: string;
  scopes: readonly string[];
  /** Which subject a run uses for this server. Defaults to the team bot. */
  grant?: "team" | "requester";
  /** Explicit origins for providers that split discovery, authorization and token services. */
  additionalOrigins?: readonly string[];
  /** Cleartext is available only to explicitly configured loopback fixtures. */
  loopbackTest?: boolean;
}

export function endpoint(
  value: unknown,
  config: Provider,
  scope: "issuer" | "resource" = "issuer",
): URL {
  const url = new URL(field(value));
  if (!allowedOutboundUrl(url, config.loopbackTest)) fail("Untrusted OAuth endpoint");
  const resource = new URL(config.resource).origin;
  if (scope === "resource") {
    if (url.origin !== resource) fail("Untrusted resource metadata origin");
  } else {
    const issuer = new URL(config.issuer).origin;
    if (
      url.origin !== issuer &&
      (url.origin === resource ||
        !config.additionalOrigins?.some((allowed) => new URL(allowed).origin === url.origin))
    )
      fail("Untrusted authorization server origin");
  }
  return url;
}

export function registrationMetadata(key: SigningKey) {
  const jwks = publicJwks(key);
  assertPublicOnly(jwks);
  return {
    client_name: "Agentrail Factory",
    redirect_uris: [REDIRECT],
    response_types: ["code"],
    grant_types: ["authorization_code", "refresh_token", DEVICE_GRANT],
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_signing_alg: "ES256",
    jwks,
  };
}

export function clientMetadataDocument(clientId: string, key: SigningKey) {
  const url = new URL(clientId);
  if (
    url.href !== clientId ||
    url.protocol !== "https:" ||
    url.pathname === "/" ||
    url.username ||
    url.password ||
    url.hash
  )
    fail("Configure an HTTPS client metadata document URL with a path");
  return { client_id: clientId, ...registrationMetadata(key) };
}

export type Json = Record<string, unknown>;
export async function object(response: Response): Promise<Json> {
  const reader = response.body?.getReader();
  if (!reader) fail("Empty OAuth response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 256 * 1024) {
      await reader.cancel();
      fail("OAuth response exceeds size limit");
    }
    chunks.push(value);
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  if (!body || typeof body !== "object" || Array.isArray(body)) fail("Invalid OAuth metadata");
  return body as Json;
}

/** Wave 3 must supply a transport that refuses private and reserved addresses after DNS
 * resolution and dials only the validated address, e.g. through factory-net. */
export type OAuthTransport = (url: URL, init: RequestInit) => Promise<Response>;

export function request(transport: OAuthTransport, url: URL, init: RequestInit): Promise<Response> {
  const timeout = AbortSignal.timeout(15_000);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return transport(url, { ...init, signal, redirect: "error" });
}

async function metadata(
  transport: OAuthTransport,
  signal: AbortSignal,
  urls: URL[],
): Promise<Json> {
  for (const url of new Set(urls.map(String))) {
    const res = await request(transport, new URL(url), { signal });
    if (res.ok) return object(res);
    await res.body?.cancel();
    if (res.status !== 404 && res.status !== 405) break;
  }
  return fail("OAuth metadata unavailable");
}

function wellKnown(url: URL, name: string, withPath = true) {
  const suffix = withPath && url.pathname !== "/" ? url.pathname : "";
  return new URL(`/.well-known/${name}${suffix}`, url.origin);
}

/** A comma can separate challenges or parameters, and can also occur inside quoted strings. */
function bearerParameters(header: string) {
  const parameters = new Map<string, string>();
  let bearer = false;
  for (const [part] of header.matchAll(/(?:[^",]|"(?:\\.|[^"\\])*")+/g)) {
    let parameter = part.trim();
    const scheme = /^([\w-]+)(?:\s+(?!\s*=)|$)/.exec(parameter);
    if (scheme) {
      bearer = scheme[1]?.toLowerCase() === "bearer";
      parameter = parameter.slice(scheme[0].length);
    }
    if (!bearer) continue;
    const entry = /^([\w-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^\s,]+))$/.exec(parameter);
    if (!entry?.[1]) continue;
    const name = entry[1].toLowerCase();
    if (parameters.has(name)) fail("Ambiguous OAuth challenge");
    parameters.set(name, (entry[2] ?? entry[3] ?? "").replace(/\\(.)/g, "$1"));
  }
  return parameters;
}

export async function discover(config: Provider, transport: OAuthTransport, signal: AbortSignal) {
  const resource = endpoint(config.resource, config, "resource");
  const issuer = endpoint(config.issuer, config);
  if (issuer.search) fail("Invalid authorization server issuer");
  const advertised = await request(transport, resource, { signal });
  const challenge = advertised.status === 401 ? advertised.headers.get("www-authenticate") : null;
  await advertised.body?.cancel();
  const parameters = bearerParameters(challenge ?? "");
  const hint = parameters.get("resource_metadata");
  const required = parseScope(parameters.get("scope") ?? "");
  if (!required || required.some((scope) => !config.scopes.includes(scope)))
    fail("Resource requires scopes outside the configured connection");
  const protectedResource = await metadata(
    transport,
    signal,
    hint
      ? [endpoint(hint, config, "resource")]
      : [
          wellKnown(resource, "oauth-protected-resource"),
          wellKnown(resource, "oauth-protected-resource", false),
        ],
  );
  if (
    protectedResource.resource !== config.resource ||
    !Array.isArray(protectedResource.authorization_servers) ||
    !protectedResource.authorization_servers.includes(config.issuer)
  )
    fail("Protected resource or issuer mismatch");
  const as = await metadata(transport, signal, [
    wellKnown(issuer, "oauth-authorization-server"),
    wellKnown(issuer, "openid-configuration"),
    new URL(`${config.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`),
  ]);
  if (as.issuer !== config.issuer) fail("Authorization server issuer mismatch");
  return as;
}

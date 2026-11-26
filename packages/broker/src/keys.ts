import {
  type CryptoKey,
  calculateJwkThumbprint,
  createLocalJWKSet,
  createRemoteJWKSet,
  customFetch,
  exportJWK,
  exportPKCS8,
  generateKeyPair,
  importJWK,
  type JSONWebKeySet,
  type JWK,
  type JWTVerifyGetKey,
} from "jose";

/** The one signature algorithm this package issues and accepts. */
export const SIGNING_ALG = "ES256";

export interface SigningKey {
  readonly kid: string;
  readonly alg: typeof SIGNING_ALG;
  readonly privateKey: CryptoKey;
  /** Public half only: safe to publish in a JWKS. */
  readonly publicJwk: JWK;
}

/** Generates a fresh P-256 key. Keys are always made at runtime, never committed. */
export async function generateSigningKey(): Promise<SigningKey> {
  const { publicKey, privateKey } = await generateKeyPair(SIGNING_ALG, { extractable: true });
  const jwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(jwk);
  return {
    kid,
    alg: SIGNING_ALG,
    privateKey,
    publicJwk: { ...jwk, kid, alg: SIGNING_ALG, use: "sig" },
  };
}

export function publicJwks(...keys: readonly SigningKey[]): JSONWebKeySet {
  return { keys: keys.map((key) => key.publicJwk) };
}

/** PKCS#8 PEM, for tools that read a key file (agentgateway's `privateKeyJwt`). */
export function exportPrivateKeyPem(key: SigningKey): Promise<string> {
  return exportPKCS8(key.privateKey);
}

/** Private JWK, for handing a runtime-generated key to another local process. */
export async function exportPrivateJwk(key: SigningKey): Promise<JWK> {
  const jwk = await exportJWK(key.privateKey);
  return { ...jwk, kid: key.kid, alg: SIGNING_ALG, use: "sig" };
}

export async function importSigningKey(privateJwk: JWK): Promise<SigningKey> {
  if (privateJwk.kty !== "EC" || privateJwk.crv !== "P-256" || typeof privateJwk.d !== "string") {
    throw new TypeError("expected a private P-256 JWK");
  }
  const privateKey = await importJWK(privateJwk, SIGNING_ALG, { extractable: true });
  if (privateKey instanceof Uint8Array) {
    throw new TypeError("expected an asymmetric key");
  }
  const { kty, crv, x, y } = privateJwk;
  const publicOnly: JWK = { kty, crv };
  if (x !== undefined) publicOnly.x = x;
  if (y !== undefined) publicOnly.y = y;
  const kid = privateJwk.kid ?? (await calculateJwkThumbprint(publicOnly));
  return {
    kid,
    alg: SIGNING_ALG,
    privateKey,
    publicJwk: { ...publicOnly, kid, alg: SIGNING_ALG, use: "sig" },
  };
}

/** Where a verifier finds a signer's public keys. */
export type JwksSource =
  | { readonly jwks: JSONWebKeySet }
  | {
      readonly url: string;
      /** Refresh on every verification to enforce the published rotation window. */
      readonly rotating?: boolean;
      readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
    };

export type KeyResolver = JWTVerifyGetKey & { readonly jwks?: () => JSONWebKeySet | undefined };

export function keyResolver(source: JwksSource): KeyResolver {
  if ("jwks" in source) {
    assertPublicOnly(source.jwks);
    return createLocalJWKSet(source.jwks);
  }
  const fetchImpl = source.fetch;
  return createRemoteJWKSet(new URL(source.url), {
    timeoutDuration: 3000,
    // Short cooldown so a rotated key is picked up quickly. jose refetches only
    // on an unknown `kid`, so this does not put load on the issuer.
    cooldownDuration: 1000,
    ...(source.rotating && { cacheMaxAge: 0 }),
    ...(fetchImpl
      ? { [customFetch]: (url: string, init: RequestInit) => fetchImpl(url, init) }
      : {}),
  });
}

/** Refuses a JWKS that carries private or symmetric key material. */
export function assertPublicOnly(jwks: JSONWebKeySet): void {
  for (const jwk of jwks.keys) {
    if (jwk.kty === "oct" || "d" in jwk || "k" in jwk) {
      throw new TypeError("JWKS must contain public asymmetric keys only");
    }
  }
}

/** One signing purpose. Hand verifiers the resolver or published JWKS only. */
export function createSigningKeyRing(
  initial: SigningKey,
  now = () => Math.floor(Date.now() / 1000),
) {
  let current = initial;
  let retired: { jwk: JWK; until: number }[] = [];
  function jwks(): JSONWebKeySet {
    retired = retired.filter(({ until }) => now() < until);
    return {
      keys: [current.publicJwk, ...retired.map(({ jwk }) => jwk)].map((key) => ({ ...key })),
    };
  }
  const resolve: KeyResolver = (header, token) => createLocalJWKSet(jwks())(header, token);
  return {
    current: () => current,
    rotate(next: SigningKey, overlapSeconds: number) {
      if (
        !Number.isSafeInteger(overlapSeconds) ||
        overlapSeconds < 0 ||
        jwks().keys.some(({ kid }) => kid === next.kid)
      )
        throw new TypeError("invalid signing key rotation");
      retired.push({ jwk: current.publicJwk, until: now() + overlapSeconds });
      current = next;
    },
    jwks,
    resolve: Object.assign(resolve, { jwks }),
  };
}

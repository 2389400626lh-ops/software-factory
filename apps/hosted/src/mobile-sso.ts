import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type MobileSsoStartRequest,
  parseMobileSsoExchangeRequest,
  parseMobileSsoStartRequest,
} from "@agentrail/contracts";
import type { StoreTransaction } from "@agentrail/store";
import { issueMobileSession } from "./mobile-auth.ts";
import { type Catalog, fail } from "./model.ts";
import { digest } from "./storage.ts";

export const callbackPath = "/api/hosted/mobile/auth/sso/callback";
export interface MobileSsoOptions {
  httpsCallback?: string;
  /** The adapter verifies provider identity and transaction state before returning a hosted user ID. */
  providers?: readonly {
    id: string;
    label: string;
    kind: "oidc" | "saml";
    authorizeUrl(transactionId: string, callbackUrl: string): string;
    authenticate(req: Request, transactionId: string): Promise<string | undefined>;
  }[];
}

type Pending = { input: MobileSsoStartRequest; until: number };
type Grant = Pending & { userId: string };
const opaque = () => randomBytes(32).toString("base64url");

export async function startMobileSso(
  tx: StoreTransaction,
  body: unknown,
  origin: string,
  options: MobileSsoOptions,
) {
  const input = parseMobileSsoStartRequest(body, options.httpsCallback);
  if (!input) fail(400, "Invalid SSO start request");
  const provider = options.providers?.find((p) => p.id === input.providerId);
  if (options.providers?.length && !provider) fail(400, "Unknown provider");
  const transactionId = opaque();
  const until = Date.now() + 300_000;
  await tx.put(
    "checkpoint",
    `mobile-sso-tx/${transactionId}`,
    JSON.stringify({ input, until } satisfies Pending),
  );
  const callbackUrl = new URL(callbackPath, origin);
  callbackUrl.searchParams.set("transactionId", transactionId);
  const authorizeUrl = provider?.authorizeUrl(transactionId, callbackUrl.href) ?? callbackUrl.href;
  return Response.json({ authorizeUrl, transactionId, expiresAt: new Date(until).toISOString() });
}

export async function pendingMobileSso(tx: StoreTransaction, transactionId: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(transactionId)) fail(401, "Invalid SSO transaction");
  const raw = await tx.get("checkpoint", `mobile-sso-tx/${transactionId}`);
  const pending: Pending | undefined = raw ? JSON.parse(raw) : undefined;
  if (!pending || pending.until <= Date.now()) fail(401, "Invalid SSO transaction");
  return pending;
}

/** Trusted provider completion only. The public callback authenticates before calling this. */
export async function completeMobileSsoTransaction(
  tx: StoreTransaction,
  s: Catalog,
  transactionId: string,
  userId: string,
  providerId?: string,
) {
  const key = `mobile-sso-tx/${transactionId}`;
  const pending = await pendingMobileSso(tx, transactionId);
  if (
    (providerId !== undefined && pending.input.providerId !== providerId) ||
    !s.users.some((u) => u.id === userId)
  )
    fail(401, "Invalid SSO transaction");
  const code = opaque();
  await tx.put("checkpoint", key, "");
  await tx.put(
    "checkpoint",
    `mobile-sso-code/${digest(code)}`,
    JSON.stringify({ ...pending, userId, until: Date.now() + 60_000 } satisfies Grant),
  );
  const redirect = new URL(pending.input.redirectUri);
  redirect.searchParams.set("code", code);
  redirect.searchParams.set("state", pending.input.state);
  return new Response(null, {
    status: 302,
    headers: { location: redirect.href, "referrer-policy": "no-referrer" },
  });
}

export async function exchangeMobileSso(tx: StoreTransaction, s: Catalog, body: unknown) {
  const input = parseMobileSsoExchangeRequest(body);
  if (!input) fail(400, "Invalid SSO exchange request");
  const key = `mobile-sso-code/${digest(input.code)}`;
  const raw = await tx.get("checkpoint", key);
  if (!raw) fail(401, "Invalid SSO code");
  const grant: Grant = JSON.parse(raw);
  await tx.put("checkpoint", key, "");
  const expected = Buffer.from(grant.input.codeChallenge);
  const actual = Buffer.from(createHash("sha256").update(input.codeVerifier).digest("base64url"));
  const user = s.users.find((u) => u.id === grant.userId);
  if (
    !user ||
    grant.until <= Date.now() ||
    grant.input.state !== input.state ||
    grant.input.deviceId !== input.deviceId ||
    expected.length !== actual.length ||
    !timingSafeEqual(actual, expected)
  )
    return Response.json({ error: "Invalid SSO code" }, { status: 401 });
  return issueMobileSession(s, user, grant.input);
}

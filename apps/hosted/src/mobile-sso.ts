import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type MobileSsoStartRequest,
  parseMobileSsoExchangeRequest,
  parseMobileSsoStartRequest,
} from "@agentrail/contracts";
import type { StoreTransaction } from "@agentrail/store";
import { issueMobileSession } from "./mobile-auth.ts";
import { type Catalog, fail } from "./model.ts";
import type { HostedDirectory } from "./scim.ts";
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
type Grant = Pending & { userId: string; generation?: string | undefined };
type SsoIndex = { tx: Record<string, number>; code: Record<string, number> };
const indexKey = "mobile-sso-index";
const opaque = () => randomBytes(32).toString("base64url");

async function loadIndex(tx: StoreTransaction): Promise<{ index: SsoIndex; raw: string }> {
  const raw = (await tx.get("checkpoint", indexKey)) ?? '{"tx":{},"code":{}}';
  const parsed = JSON.parse(raw) as Partial<SsoIndex>;
  return { index: { tx: parsed.tx ?? {}, code: parsed.code ?? {} }, raw };
}

async function sweepAndSaveIndex(tx: StoreTransaction, index: SsoIndex, raw: string, now: number) {
  for (const [id, until] of Object.entries(index.tx)) {
    if (until <= now) {
      await tx.put("checkpoint", `mobile-sso-tx/${id}`, "");
      delete index.tx[id];
    }
  }
  for (const [hash, until] of Object.entries(index.code)) {
    if (until <= now) {
      await tx.put("checkpoint", `mobile-sso-code/${hash}`, "");
      delete index.code[hash];
    }
  }
  const next = JSON.stringify(index);
  if (next !== raw) await tx.put("checkpoint", indexKey, next);
}

export async function startMobileSso(
  tx: StoreTransaction,
  body: unknown,
  origin: string,
  options: MobileSsoOptions,
) {
  if (!options.providers?.length) fail(404, "Workspace SSO unavailable");
  const input = parseMobileSsoStartRequest(body, options.httpsCallback);
  if (!input) fail(400, "Invalid SSO start request");
  const provider = options.providers.find((p) => p.id === input.providerId);
  if (!provider) fail(400, "Unknown provider");
  const now = Date.now();
  const { index, raw } = await loadIndex(tx);
  const transactionId = opaque();
  const until = now + 300_000;
  await tx.put(
    "checkpoint",
    `mobile-sso-tx/${transactionId}`,
    JSON.stringify({ input, until } satisfies Pending),
  );
  index.tx[transactionId] = until;
  await sweepAndSaveIndex(tx, index, raw, now);
  const callbackUrl = new URL(callbackPath, origin);
  callbackUrl.searchParams.set("transactionId", transactionId);
  const authorizeUrl = provider.authorizeUrl(transactionId, callbackUrl.href);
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
  directory?: HostedDirectory,
) {
  const key = `mobile-sso-tx/${transactionId}`;
  const pending = await pendingMobileSso(tx, transactionId);
  if (
    (providerId !== undefined && pending.input.providerId !== providerId) ||
    !s.users.some((u) => u.id === userId)
  )
    fail(401, "Invalid SSO transaction");
  const now = Date.now();
  const { index, raw } = await loadIndex(tx);
  const code = opaque();
  const codeHash = digest(code);
  const codeUntil = now + 60_000;
  await tx.put("checkpoint", key, "");
  delete index.tx[transactionId];
  await tx.put(
    "checkpoint",
    `mobile-sso-code/${codeHash}`,
    JSON.stringify({
      ...pending,
      userId,
      generation: directory?.capture(userId),
      until: codeUntil,
    } satisfies Grant),
  );
  index.code[codeHash] = codeUntil;
  await sweepAndSaveIndex(tx, index, raw, now);
  const redirect = new URL(pending.input.redirectUri);
  redirect.searchParams.set("code", code);
  redirect.searchParams.set("state", pending.input.state);
  return new Response(null, {
    status: 302,
    headers: { location: redirect.href, "referrer-policy": "no-referrer" },
  });
}

export async function exchangeMobileSso(
  tx: StoreTransaction,
  s: Catalog,
  body: unknown,
  directory?: HostedDirectory,
) {
  const input = parseMobileSsoExchangeRequest(body);
  if (!input) fail(400, "Invalid SSO exchange request");
  const now = Date.now();
  const codeHash = digest(input.code);
  const key = `mobile-sso-code/${codeHash}`;
  const raw = await tx.get("checkpoint", key);
  if (!raw) fail(401, "Invalid SSO code");
  const grant: Grant = JSON.parse(raw);
  await tx.put("checkpoint", key, "");
  const { index, raw: rawIndex } = await loadIndex(tx);
  delete index.code[codeHash];
  await sweepAndSaveIndex(tx, index, rawIndex, now);
  const expected = Buffer.from(grant.input.codeChallenge);
  const actual = Buffer.from(createHash("sha256").update(input.codeVerifier).digest("base64url"));
  const user = s.users.find((u) => u.id === grant.userId);
  if (
    !user ||
    (directory && !directory.eligible(user.id, grant.generation)) ||
    grant.until <= now ||
    grant.input.state !== input.state ||
    grant.input.deviceId !== input.deviceId ||
    expected.length !== actual.length ||
    !timingSafeEqual(actual, expected)
  )
    return Response.json({ error: "Invalid SSO code" }, { status: 401 });
  return issueMobileSession(s, user, grant.input, Date.now(), directory);
}

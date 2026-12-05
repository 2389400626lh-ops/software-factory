import { createHmac, randomBytes } from "node:crypto";
import {
  type MobileAuthResponse,
  type MobileSessionSummary,
  type MobileSessionsResponse,
  parseMobileLoginRequest,
  parseMobileRefreshRequest,
  HOSTED_MOBILE_ROUTES as routes,
} from "@agentrail/contracts";
import type { MobileDeviceTokenStore } from "@agentrail/notify";
import { type Catalog, fail, id, publicUser, type User } from "./model.ts";
import { matchesPassword } from "./security.ts";
import { digest } from "./storage.ts";

const accessLifetime = 15 * 60_000;
const familyLifetime = 30 * 86_400_000;
const retryGrace = 30_000;
// Run the same scrypt operation for a missing account as for a registered one.
const dummyHash = `${"0".repeat(32)}.${"0".repeat(128)}`;
const nonce = () => randomBytes(32).toString("base64url");
const unauthorized = () => Response.json({ error: "Invalid credentials" }, { status: 401 });

export type DeviceFamily = {
  device: MobileSessionSummary;
  userId: string;
  until: number;
  accessUntil: number;
  access: string;
  refresh: string;
  spent: string[];
  rotationNonce?: string;
  retryUntil?: number;
};

export function mobileIdentity(s: Catalog, bearer: string, selected: string | null) {
  const hash = digest(bearer);
  const now = Date.now();
  const family = s.deviceFamilies?.find(
    (f) => f.access === hash && f.accessUntil > now && f.until > now,
  );
  const user = family && s.users.find((u) => u.id === family.userId);
  const activeId =
    selected &&
    user &&
    s.workspaces.some((w) => w.id === selected && w.members.some((m) => m.userId === user.id))
      ? selected
      : undefined;
  return { family, ...(user && { user }), ...(activeId && { activeId }) };
}

function tokens(
  f: DeviceFamily,
  accessToken: string,
  refreshToken: string,
  s: Catalog,
  user: User,
) {
  const workspaces = s.workspaces.flatMap(({ id, name, slug, members }) => {
    const member = members.find((m) => m.userId === user.id);
    return member ? [{ id, name, slug, role: member.role }] : [];
  });
  return Response.json({
    deviceSessionId: f.device.deviceSessionId,
    accessToken,
    refreshToken,
    expiresAt: new Date(f.accessUntil).toISOString(),
    user: publicUser(user),
    workspaces,
    activeWorkspace: workspaces[0] ?? null,
  } satisfies MobileAuthResponse);
}

function throttled(s: Catalog, email: string, ip: string, now: number) {
  s.mobileLoginAttempts ??= {};
  const buckets = s.mobileLoginAttempts;
  for (const [key, bucket] of Object.entries(buckets)) if (bucket.until <= now) delete buckets[key];
  const keys = [digest("email/" + email), digest("ip/" + ip)];
  if (keys.some((k) => (buckets[k]?.count ?? 0) >= 10)) return true;
  for (const k of keys) {
    buckets[k] ??= { until: now + accessLifetime, count: 0 };
    buckets[k].count++;
  }
  return false;
}

// Only possession of the predecessor permits reconstructing the pair during grace.
// The persisted nonce is fresh for each rotation and cannot itself produce either token.
function successor(predecessor: string, rotationNonce: string, purpose: "refresh" | "access") {
  return createHmac("sha256", predecessor)
    .update(purpose + "/" + rotationNonce)
    .digest("base64url");
}

// The caller commits the catalog on error responses too (throttle accounting and replay revocation).
export function mobileAuth(
  s: Catalog,
  req: Request,
  path: string,
  input: unknown,
  ip: string,
  registrations: MobileDeviceTokenStore,
  family?: DeviceFamily,
) {
  const now = Date.now();
  // A token-store failure must never restore a revoked access/refresh family.
  function unregister(sessionId: string) {
    try {
      registrations.removeBySession(sessionId);
    } catch {
      s.pendingPushRemovals ??= [];
      s.pendingPushRemovals.push(sessionId);
    }
  }
  const pending = s.pendingPushRemovals;
  delete s.pendingPushRemovals;
  for (const sessionId of pending ?? []) unregister(sessionId);
  const families = (s.deviceFamilies ?? []).filter((f) => {
    if (f.until > now) return true;
    unregister(f.device.deviceSessionId);
    return false;
  });
  function revoke(target: DeviceFamily) {
    unregister(target.device.deviceSessionId);
    s.deviceFamilies = families.filter((row) => row !== target);
  }
  s.deviceFamilies = families;
  if (path === routes.login && req.method === "POST") {
    const login = parseMobileLoginRequest(input);
    if (!login) fail(400, "Invalid login request");
    if (throttled(s, login.email, ip, now))
      return Response.json({ error: "Too many login attempts" }, { status: 429 });
    const user = s.users.find((u) => u.email === login.email && u.passwordHash);
    if (!matchesPassword(login.password, user?.passwordHash ?? dummyHash) || !user)
      return unauthorized();
    const access = nonce(),
      refresh = nonce(),
      stamp = new Date(now).toISOString();
    const f: DeviceFamily = {
      device: {
        deviceSessionId: id(),
        deviceId: login.deviceId,
        deviceName: login.deviceName,
        platform: login.platform,
        createdAt: stamp,
        lastUsedAt: stamp,
      },
      userId: user.id,
      until: now + familyLifetime,
      accessUntil: now + accessLifetime,
      access: digest(access),
      refresh: digest(refresh),
      spent: [],
    };
    families.push(f);
    return tokens(f, access, refresh, s, user);
  }
  if (path === routes.refresh && req.method === "POST") {
    const refresh = parseMobileRefreshRequest(input);
    if (!refresh) fail(400, "Invalid refresh request");
    const hash = digest(refresh.refreshToken);
    const f = families.find((f) => f.refresh === hash || f.spent.includes(hash));
    const user = f && s.users.find((u) => u.id === f.userId);
    if (!f || !user) return unauthorized();
    const current = f.refresh === hash;
    if (current) {
      f.spent.push(hash);
      f.rotationNonce = nonce();
      f.retryUntil = now + retryGrace;
      f.accessUntil = Math.min(now + accessLifetime, f.until);
      f.device.lastUsedAt = new Date(now).toISOString();
    } else if (hash !== f.spent.at(-1) || now >= (f.retryUntil ?? 0)) {
      revoke(f);
      return unauthorized();
    }
    const access = successor(refresh.refreshToken, f.rotationNonce!, "access");
    const next = successor(refresh.refreshToken, f.rotationNonce!, "refresh");
    f.access = digest(access);
    f.refresh = digest(next);
    return tokens(f, access, next, s, user);
  }
  if (!family) fail(401, "Device session required");
  if (path === routes.sessions && req.method === "GET")
    return Response.json({
      sessions: families.filter((f) => f.userId === family.userId).map((f) => f.device),
    } satisfies MobileSessionsResponse);
  let target = family;
  if (path.startsWith(routes.sessions + "/") && req.method === "DELETE") {
    const selected = families.find(
      (f) =>
        f.device.deviceSessionId === path.slice(routes.sessions.length + 1) &&
        f.userId === family.userId,
    );
    if (!selected) fail(404, "Unknown device session");
    target = selected;
  } else if (path !== routes.logout || req.method !== "POST") fail(404, "Unknown mobile route");
  revoke(target);
  return new Response(null, { status: 204 });
}

export const credentialExchange = (method: string, path: string) =>
  method === "POST" && (path === routes.login || path === routes.refresh);

export function bearerAllowed(method: string, path: string) {
  if (credentialExchange(method, path)) return true;
  if (
    method === "GET" &&
    [routes.sessions, "/api/hosted/session", "/api/hosted/workspaces"].includes(path)
  )
    return true;
  if (method === "POST" && (path === routes.logout || path === routes.pushDevices)) return true;
  if (
    method === "DELETE" &&
    [routes.sessions, routes.pushDevices].some(
      (base) => path.startsWith(base + "/") && /^[\w-]+$/.test(path.slice(base.length + 1)),
    )
  )
    return true;
  if (method === "GET" || method === "HEAD") return path.startsWith("/api/v0/");
  return method === "POST" && /^\/api\/v0\/runs\/r_\w+\/actions$/.test(path);
}

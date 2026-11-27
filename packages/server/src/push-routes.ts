/**
 * `TEAM_API_ROUTES.pushKey`, `pushSubscriptions` and `pushSubscription` (P2-38): web push
 * registrations over P2-25's subscription store, which P2-31 opens in `factory up`.
 *
 * - Every route is the caller's own: a registration is stored under the person the edge
 *   authenticated, and only that person's are listed or removed. Someone else's id is a 404,
 *   the same as an unknown one.
 * - An endpoint must be an `https:` URL whose host is not a literal private, loopback or
 *   link-local address (`allowedOutboundUrl`); the sender's transport checks resolved addresses
 *   again when it delivers.
 * - A person holds at most 16 registrations; a 17th replaces the oldest.
 *
 * Without the option (web push off), in solo mode and on a replica, they answer 404.
 */
import {
  type PushKeyResponse,
  type PushRegistrationResponse,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import type { Context, Hono } from "hono";
import { allowedOutboundUrl } from "../../net/src/outbound.ts";
import type { PushSubscriptions } from "../../notify/src/push-subscriptions.ts";
import { isRecord } from "./requests.ts";
import type { Caller, ServerEnv } from "./team.ts";

export interface PushOptions {
  /** The coordinator's VAPID public key, base64url (P2-31's signer). */
  publicKey: string;
  subscriptions: PushSubscriptions;
}

type Helpers = {
  error(c: Context, status: number, message: string): Response;
  jsonBody(
    c: Context,
    max?: number,
  ): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }>;
  caller(c: Context<ServerEnv>): Caller | undefined;
};

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_ENDPOINT = 2048;

/** A subscription request, checked, or why it isn't one. */
export function parseSubscription(
  value: unknown,
): { endpoint: string; keys: { p256dh: string; auth: string } } | string {
  if (!isRecord(value) || typeof value.endpoint !== "string" || !isRecord(value.keys))
    return "a push subscription is { endpoint, keys: { p256dh, auth } }";
  const { endpoint } = value;
  const { p256dh, auth } = value.keys;
  if (endpoint.length > MAX_ENDPOINT) return "the endpoint is too long";
  const url = URL.parse(endpoint);
  if (!url || !allowedOutboundUrl(url)) return "the endpoint must be an https URL on a public host";
  if (typeof p256dh !== "string" || typeof auth !== "string")
    return "keys.p256dh and keys.auth are base64url text";
  if (!BASE64URL.test(p256dh) || p256dh.length > 128 || !BASE64URL.test(auth) || auth.length > 64)
    return "keys.p256dh and keys.auth are base64url text";
  return { endpoint: url.href, keys: { p256dh, auth } };
}

export function pushRoutes(
  app: Hono<ServerEnv>,
  options: PushOptions | undefined,
  helpers: Helpers,
) {
  const { error, jsonBody } = helpers;
  /** A person's id: registrations are stored under the directory user the edge authenticated. */
  function person(c: Context<ServerEnv>) {
    const caller = options ? helpers.caller(c) : undefined;
    return caller?.actor.kind === "user" ? caller.actor.id : undefined;
  }

  app.get(TEAM_API_ROUTES.pushKey, (c) => {
    if (!options || !person(c)) return error(c, 404, "web push is off");
    return c.json({ publicKey: options.publicKey } satisfies PushKeyResponse);
  });

  app.post(TEAM_API_ROUTES.pushSubscriptions, async (c) => {
    const user = person(c);
    if (!options || !user) return error(c, 404, "web push is off");
    const parsed = await jsonBody(c);
    if (!parsed.ok) return parsed.response;
    const subscription = parseSubscription(parsed.value);
    if (typeof subscription === "string") return error(c, 400, subscription);
    const store = options.subscriptions;
    let registration: { registrationId: string };
    try {
      registration = await store.put(user, subscription);
    } catch (problem) {
      if (!(problem instanceof RangeError)) {
        if (problem instanceof TypeError) return error(c, 400, "invalid push subscription");
        throw problem;
      }
      // At the limit, a 17th replaces the oldest. The store checked the subscription before
      // its limit, so this one is valid and the second put stores it.
      const oldest = store.list(user)[0];
      if (!oldest) throw problem;
      store.remove(user, oldest.registrationId);
      registration = await store.put(user, subscription);
    }
    return c.json(
      { registrationId: registration.registrationId } satisfies PushRegistrationResponse,
      201,
    );
  });

  app.delete(TEAM_API_ROUTES.pushSubscription, (c) => {
    const user = person(c);
    if (!options || !user) return error(c, 404, "web push is off");
    const id = c.req.param("id");
    const store = options.subscriptions;
    if (!store.list(user).some((r) => r.registrationId === id))
      return error(c, 404, "unknown push registration");
    store.remove(user, id);
    return c.body(null, 204);
  });
}

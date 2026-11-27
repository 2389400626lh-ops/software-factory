/**
 * Web push for the Inbox (P2-25's notifier, P2-38's routes): this browser subscribes with the
 * coordinator's VAPID key and registers the subscription for the signed-in person, and can take
 * it back. The service worker (`public/sw.js`) shows what arrives: a run id, an Inbox item id and
 * its kind, never the item's text.
 *
 * Browsers allow push only in a secure context (HTTPS, or localhost), with a service worker; iOS
 * also wants the app added to the home screen. Where it can't work, `pushAvailability` says why,
 * plainly. The browser's objects are injected (`PushEnv`), so this runs under test with fakes.
 */
import type { PushSubscriptionRequest } from "@agentrail/contracts";
import type { FactoryClient, Result } from "../data/client.ts";

/** The part of a browser `PushSubscription` this uses. */
export type PushSub = {
  endpoint: string;
  options?: { applicationServerKey?: ArrayBuffer | null };
  toJSON(): { endpoint?: string; keys?: Record<string, string> };
  unsubscribe(): Promise<boolean>;
};

/** The part of a `ServiceWorkerRegistration` this uses. */
export type PushRegistrationLike = {
  pushManager: {
    getSubscription(): Promise<PushSub | null>;
    subscribe(options: {
      userVisibleOnly: true;
      applicationServerKey: Uint8Array<ArrayBuffer>;
    }): Promise<PushSub>;
  };
};

export type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export type PushEnv = {
  /** `window.isSecureContext` */
  secure: boolean;
  /** `location.origin`, to name it when it isn't secure */
  origin: string;
  serviceWorker?: {
    register(url: string, options?: { scope?: string }): Promise<unknown>;
    getRegistration(scope?: string): Promise<PushRegistrationLike | undefined>;
    /** Resolves once a service worker is active (`navigator.serviceWorker.ready`) */
    ready(): Promise<PushRegistrationLike>;
  };
  /** `"PushManager" in window` */
  pushManager: boolean;
  notification?: {
    permission(): "default" | "granted" | "denied";
    requestPermission(): Promise<"default" | "granted" | "denied">;
  };
  /** Where this browser keeps its registration id, to unregister it later */
  storage?: StorageLike;
  /** The browser's user agent, only to say what iOS needs */
  userAgent?: string;
  /** Launched from the home screen (`display-mode: standalone`) */
  standalone?: boolean;
};

export const SW_URL = "/sw.js";
export const STORAGE_KEY = "sf.push.registration";

export type Availability =
  | { ok: true }
  | { ok: false; reason: "insecure" | "unsupported" | "ios_install" | "denied"; text: string };

const isIos = (ua: string | undefined) => !!ua && /\b(iPhone|iPad|iPod)\b/.test(ua);

/** Whether this browser can take push from this page, and if not, why, in a person's words. */
export function pushAvailability(env: PushEnv): Availability {
  if (!env.secure)
    return {
      ok: false,
      reason: "insecure",
      text: `Notifications need a secure page: HTTPS, or localhost. This page (${env.origin}) is plain HTTP, so the browser won't let it subscribe. Open the factory over HTTPS, or on this machine at http://localhost.`,
    };
  if (!env.serviceWorker || !env.pushManager || !env.notification) {
    if (isIos(env.userAgent) && !env.standalone)
      return {
        ok: false,
        reason: "ios_install",
        text: "On iPhone and iPad, notifications work only once the factory is added to the home screen (Share, then Add to Home Screen) and opened from there.",
      };
    return {
      ok: false,
      reason: "unsupported",
      text: "This browser can't take web push notifications.",
    };
  }
  if (env.notification.permission() === "denied")
    return {
      ok: false,
      reason: "denied",
      text: "Notifications are blocked for this site in the browser's settings. Allow them there, then turn them on here.",
    };
  return { ok: true };
}

/** base64url (VAPID public key) → bytes, for `applicationServerKey`. */
export function base64UrlBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const sameBytes = (a: ArrayBuffer | null | undefined, b: Uint8Array): boolean => {
  if (!a) return false;
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
};

type Stored = { endpoint: string; id: string };

function readStored(storage: StorageLike | undefined): Stored | undefined {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    const v = JSON.parse(raw) as Partial<Stored>;
    return typeof v.endpoint === "string" && typeof v.id === "string"
      ? { endpoint: v.endpoint, id: v.id }
      : undefined;
  } catch {
    return undefined;
  }
}

function writeStored(storage: StorageLike | undefined, value: Stored | undefined) {
  try {
    if (value) storage?.setItem(STORAGE_KEY, JSON.stringify(value));
    else storage?.removeItem(STORAGE_KEY);
  } catch {
    // Private windows may refuse storage: the subscription still works, only unregistering by id
    // later can't be done from this browser
  }
}

/** The subscription as `PushSubscriptionRequest`, or why it can't be sent. */
export function requestOf(sub: PushSub): PushSubscriptionRequest | undefined {
  const json = sub.toJSON();
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  const endpoint = json.endpoint ?? sub.endpoint;
  if (!endpoint || !p256dh || !auth) return undefined;
  return { endpoint, keys: { p256dh, auth } };
}

export type PushState =
  | { on: false }
  /** `registrationId` is undefined when this browser lost it (cleared storage) */
  | { on: true; endpoint: string; registrationId?: string };

/** Is this browser subscribed, and under which registration? Never asks for permission. */
export async function pushState(env: PushEnv): Promise<PushState> {
  if (!pushAvailability(env).ok || !env.serviceWorker) return { on: false };
  const reg = await env.serviceWorker.getRegistration("/").catch(() => undefined);
  const sub = await reg?.pushManager.getSubscription().catch(() => null);
  if (!sub) return { on: false };
  const stored = readStored(env.storage);
  return stored?.endpoint === sub.endpoint
    ? { on: true, endpoint: sub.endpoint, registrationId: stored.id }
    : { on: true, endpoint: sub.endpoint };
}

type PushClient = Pick<FactoryClient, "pushKey" | "registerPush" | "unregisterPush">;

/**
 * Turns notifications on: asks for permission first (while the click still counts as the
 * person's), then the key, the service worker, the subscription (replacing one made with another
 * key), and registers it with the factory.
 */
export async function turnOnPush(env: PushEnv, client: PushClient): Promise<Result<PushState>> {
  const available = pushAvailability(env);
  if (!available.ok) return { ok: false, error: available.text };
  const sw = env.serviceWorker;
  const notification = env.notification;
  if (!sw || !notification) return { ok: false, error: "This browser can't take web push" };
  const permission = await notification.requestPermission();
  if (permission !== "granted")
    return {
      ok: false,
      error:
        permission === "denied"
          ? "Notifications are blocked for this site. Allow them in the browser's settings, then try again."
          : "The browser didn't get permission to show notifications.",
    };
  const key = await client.pushKey();
  if (!key.ok) return key;
  let applicationServerKey: Uint8Array<ArrayBuffer>;
  try {
    applicationServerKey = base64UrlBytes(key.value.publicKey);
  } catch {
    return { ok: false, error: "The factory's push key isn't valid base64url" };
  }
  let sub: PushSub;
  try {
    await sw.register(SW_URL, { scope: "/" });
    const reg = await sw.ready();
    const existing = await reg.pushManager.getSubscription();
    if (existing && !sameBytes(existing.options?.applicationServerKey, applicationServerKey))
      await existing.unsubscribe();
    sub =
      existing && sameBytes(existing.options?.applicationServerKey, applicationServerKey)
        ? existing
        : await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  } catch (e) {
    return {
      ok: false,
      error: `The browser couldn't subscribe: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  const request = requestOf(sub);
  if (!request) return { ok: false, error: "The browser's subscription has no keys" };
  const registered = await client.registerPush(request);
  if (!registered.ok) {
    // Not registered: don't leave a subscription nobody sends to
    await sub.unsubscribe().catch(() => false);
    return registered;
  }
  const previous = readStored(env.storage);
  if (previous && previous.id !== registered.value.registrationId)
    await client.unregisterPush(previous.id);
  writeStored(env.storage, { endpoint: sub.endpoint, id: registered.value.registrationId });
  return {
    ok: true,
    value: { on: true, endpoint: sub.endpoint, registrationId: registered.value.registrationId },
  };
}

/**
 * Turns notifications off in this browser: unregisters it from the factory (by the id kept when
 * it registered), then unsubscribes. Without a kept id the browser still unsubscribes, and the
 * factory drops the registration the first time the push service answers that it is gone.
 */
export async function turnOffPush(env: PushEnv, client: PushClient): Promise<Result<PushState>> {
  const stored = readStored(env.storage);
  if (stored) {
    const r = await client.unregisterPush(stored.id);
    if (!r.ok) return r;
  }
  const reg = await env.serviceWorker?.getRegistration("/").catch(() => undefined);
  const sub = await reg?.pushManager.getSubscription().catch(() => null);
  if (sub) await sub.unsubscribe().catch(() => false);
  writeStored(env.storage, undefined);
  return { ok: true, value: { on: false } };
}

/** The browser's own objects as a `PushEnv`. */
export function browserPushEnv(w: Window & typeof globalThis): PushEnv {
  const nav = w.navigator;
  const sw = "serviceWorker" in nav ? nav.serviceWorker : undefined;
  const N = "Notification" in w ? w.Notification : undefined;
  let storage: StorageLike | undefined;
  try {
    storage = w.localStorage;
  } catch {
    storage = undefined;
  }
  return {
    secure: w.isSecureContext === true,
    origin: w.location.origin,
    ...(sw
      ? {
          serviceWorker: {
            register: (url, options) => sw.register(url, options),
            getRegistration: (scope) =>
              sw.getRegistration(scope) as Promise<PushRegistrationLike | undefined>,
            ready: () => sw.ready as unknown as Promise<PushRegistrationLike>,
          },
        }
      : {}),
    pushManager: "PushManager" in w,
    ...(N
      ? {
          notification: {
            permission: () => N.permission,
            requestPermission: () => N.requestPermission(),
          },
        }
      : {}),
    ...(storage ? { storage } : {}),
    userAgent: nav.userAgent,
    standalone: w.matchMedia?.("(display-mode: standalone)").matches === true,
  };
}

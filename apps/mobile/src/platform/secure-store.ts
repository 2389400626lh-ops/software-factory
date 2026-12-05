import type { ClientOptions } from "@agentrail/sdk";
import * as SecureStore from "expo-secure-store";
import type {
  MobileDeviceIdStorage,
  MobileSession,
  MobileSessionStorage,
} from "../model/session-store.ts";

const sessionKey = "agentrail.mobile.session";
const deviceKey = "agentrail.mobile.device";
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function decodeSession(raw: string): MobileSession | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { serverOrigin, deviceId, activeWorkspaceId, tokens } = value;
  if (
    !isText(serverOrigin) ||
    !isText(deviceId) ||
    (activeWorkspaceId !== null && !isText(activeWorkspaceId)) ||
    !isRecord(tokens)
  )
    return null;
  const { accessToken, refreshToken, expiresAt, deviceSessionId } = tokens;
  if (
    !isText(accessToken) ||
    !isText(refreshToken) ||
    !isText(expiresAt) ||
    !Number.isFinite(Date.parse(expiresAt)) ||
    !isText(deviceSessionId)
  )
    return null;
  return {
    serverOrigin,
    deviceId,
    activeWorkspaceId,
    tokens: { accessToken, refreshToken, expiresAt, deviceSessionId },
  };
}

export function createSecureSessionStorage(): MobileSessionStorage & MobileDeviceIdStorage {
  return {
    async load() {
      const raw = await SecureStore.getItemAsync(sessionKey, options);
      if (raw === null) return null;
      const session = decodeSession(raw);
      if (!session) await SecureStore.deleteItemAsync(sessionKey, options);
      return session;
    },
    save: (session) => SecureStore.setItemAsync(sessionKey, JSON.stringify(session), options),
    clear: () => SecureStore.deleteItemAsync(sessionKey, options),
    loadDeviceId: async () => (await SecureStore.getItemAsync(deviceKey, options)) || null,
    saveDeviceId: (deviceId) => SecureStore.setItemAsync(deviceKey, deviceId, options),
  };
}

export function createMobileFetch(): NonNullable<ClientOptions["fetch"]> {
  let transport: Promise<NonNullable<ClientOptions["fetch"]>> | undefined;
  const fallback: NonNullable<ClientOptions["fetch"]> = (url, init) => globalThis.fetch(url, init);
  return async (url, init) => {
    transport ??= import("expo/fetch")
      .then(({ fetch }) => (typeof fetch === "function" ? fetch : fallback))
      .catch(() => fallback);
    return (await transport)(url, init);
  };
}

export function generateMobileDeviceId() {
  // This installation label is independent of the server-issued session credentials.
  return (
    globalThis.crypto?.randomUUID?.() ??
    `mobile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  );
}

import type { MobileAuthTokens } from "@agentrail/contracts";

export interface MobileSession {
  serverOrigin: string;
  tokens: MobileAuthTokens;
  activeWorkspaceId: string | null;
  deviceId: string;
}

export interface MobileSessionStorage {
  load(): Promise<MobileSession | null>;
  /** Replace the session (including the full token pair) in one write. */
  save(session: MobileSession): Promise<void>;
  clear(): Promise<void>;
}

export interface MobileDeviceIdStorage {
  loadDeviceId(): Promise<string | null>;
  saveDeviceId(deviceId: string): Promise<void>;
}

export function createMemorySessionStorage(): MobileSessionStorage & MobileDeviceIdStorage {
  let session: MobileSession | null = null;
  let deviceId: string | null = null;
  return {
    async load() {
      return session && copySession(session);
    },
    async save(next) {
      session = copySession(next);
    },
    async clear() {
      session = null;
    },
    async loadDeviceId() {
      return deviceId;
    },
    async saveDeviceId(next) {
      deviceId = next;
    },
  };
}

function copySession(session: MobileSession): MobileSession {
  const { serverOrigin, activeWorkspaceId, deviceId, tokens } = session;
  const { accessToken, refreshToken, expiresAt, deviceSessionId } = tokens;
  return {
    serverOrigin,
    activeWorkspaceId,
    deviceId,
    tokens: { accessToken, refreshToken, expiresAt, deviceSessionId },
  };
}

const pendingDeviceIds = new WeakMap<MobileDeviceIdStorage, Promise<string>>();

/** The platform supplies its random ID generator and reuses the installation storage adapter. */
export async function ensureDeviceId(
  storage: MobileDeviceIdStorage,
  generate: () => string,
): Promise<string> {
  const pending = pendingDeviceIds.get(storage);
  if (pending) return pending;

  const operation = (async () => {
    const existing = await storage.loadDeviceId();
    if (existing !== null) return existing;

    const deviceId = generate();
    await storage.saveDeviceId(deviceId);
    return deviceId;
  })();
  pendingDeviceIds.set(storage, operation);
  try {
    return await operation;
  } finally {
    pendingDeviceIds.delete(storage);
  }
}

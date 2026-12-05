import { describe, expect, it } from "vitest";
import {
  createMemorySessionStorage,
  ensureDeviceId,
  type MobileSession,
} from "../src/model/session-store.ts";

const session: MobileSession = {
  serverOrigin: "https://factory.example",
  tokens: {
    accessToken: "test-token-access",
    refreshToken: "test-token-refresh",
    expiresAt: "2026-12-04T12:15:00Z",
    deviceSessionId: "test-device-session",
  },
  activeWorkspaceId: "ws-team",
  deviceId: "test-device-id",
};

describe("mobile session storage", () => {
  it("saves, loads and clears a session", async () => {
    const storage = createMemorySessionStorage();
    expect(await storage.load()).toBeNull();
    await storage.save(session);
    expect(await storage.load()).toEqual(session);
    await storage.clear();
    expect(await storage.load()).toBeNull();
  });

  it("atomically replaces the token pair and isolates stored state from mutations", async () => {
    const storage = createMemorySessionStorage();
    await storage.save(session);
    const rotated = {
      ...session,
      tokens: {
        ...session.tokens,
        accessToken: "test-token-next-access",
        refreshToken: "test-token-next-refresh",
        expiresAt: "2026-12-04T12:30:00Z",
      },
    };
    const save = storage.save(rotated);
    const load = storage.load();
    await save;
    expect(await load).toEqual(rotated);
    rotated.tokens.accessToken = "test-token-mutation";
    const loaded = await storage.load();
    expect(loaded?.tokens.accessToken).toBe("test-token-next-access");
    if (loaded) loaded.tokens.refreshToken = "test-token-mutation";
    expect((await storage.load())?.tokens.refreshToken).toBe("test-token-next-refresh");
  });

  it("generates one installation ID across concurrent calls and logout", async () => {
    const storage = createMemorySessionStorage();
    let generated = 0;
    const generate = () => `test-device-id-${++generated}`;
    expect(
      await Promise.all([ensureDeviceId(storage, generate), ensureDeviceId(storage, generate)]),
    ).toEqual(["test-device-id-1", "test-device-id-1"]);
    await storage.save(session);
    await storage.clear();
    expect(await ensureDeviceId(storage, generate)).toBe("test-device-id-1");
    expect(generated).toBe(1);
  });
});

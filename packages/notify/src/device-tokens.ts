import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { MobilePlatform, MobilePushEnvironment } from "@agentrail/contracts";

export interface MobileDeviceRegistration {
  readonly userId: string;
  readonly workspaceId: string;
  readonly deviceSessionId: string;
  readonly deviceId: string;
  readonly platform: MobilePlatform;
  readonly environment: MobilePushEnvironment;
  readonly token: string;
}

export interface MobileDeviceToken extends MobileDeviceRegistration {
  readonly registeredAt: string;
  readonly registrationId: string;
}

export interface MobileDeviceTokenStore {
  register(device: MobileDeviceRegistration): MobileDeviceToken;
  removeByDevice(userId: string, workspaceId: string, deviceId: string): void;
  removeBySession(deviceSessionId: string): void;
  /** Supplying a registration ID prevents a stale bounce from pruning a replacement. */
  removeByToken(
    platform: MobilePlatform,
    environment: MobilePushEnvironment,
    token: string,
    registrationId?: string,
  ): void;
  listForUser(userId: string, workspaceId?: string): readonly MobileDeviceToken[];
}

function store(
  load: () => MobileDeviceToken[],
  save: (rows: MobileDeviceToken[]) => void,
  cap: number,
): MobileDeviceTokenStore {
  if (!Number.isSafeInteger(cap) || cap < 1) throw new RangeError("Invalid device limit");
  function remove(predicate: (row: MobileDeviceToken) => boolean) {
    const rows = load();
    const kept = rows.filter((row) => !predicate(row));
    if (kept.length !== rows.length) save(kept);
  }
  return {
    register(device) {
      const kept = load().filter((row) => {
        const sameDevice =
          row.deviceId === device.deviceId &&
          row.userId === device.userId &&
          row.workspaceId === device.workspaceId;
        const sameToken =
          row.platform === device.platform &&
          row.environment === device.environment &&
          row.token === device.token;
        const sameOwner =
          row.userId === device.userId && row.deviceSessionId === device.deviceSessionId;
        return (
          !sameDevice && !(sameToken && (!sameOwner || row.workspaceId === device.workspaceId))
        );
      });
      const own = kept.filter((row) => row.userId === device.userId);
      const registration = {
        ...device,
        registeredAt: new Date().toISOString(),
        registrationId: crypto.randomUUID(),
      };
      save([
        ...kept.filter((row) => row.userId !== device.userId),
        ...own.slice(Math.max(0, own.length + 1 - cap)),
        registration,
      ]);
      return { ...registration };
    },
    removeByDevice(userId, workspaceId, deviceId) {
      remove(
        (row) =>
          row.userId === userId && row.workspaceId === workspaceId && row.deviceId === deviceId,
      );
    },
    removeBySession(deviceSessionId) {
      remove((row) => row.deviceSessionId === deviceSessionId);
    },
    removeByToken(platform, environment, token, registrationId) {
      remove(
        (row) =>
          row.platform === platform &&
          row.environment === environment &&
          row.token === token &&
          (registrationId === undefined || row.registrationId === registrationId),
      );
    },
    listForUser(userId, workspaceId) {
      return load()
        .filter(
          (row) =>
            row.userId === userId && (workspaceId === undefined || row.workspaceId === workspaceId),
        )
        .map((row) => ({ ...row }));
    },
  };
}

export function createMemoryMobileDeviceTokenStore(cap = 16): MobileDeviceTokenStore {
  let rows: MobileDeviceToken[] = [];
  return store(
    () => rows,
    (next) => {
      rows = next;
    },
    cap,
  );
}

/** Single coordinator writer, in a private directory, matching the web push store. */
export function createFileMobileDeviceTokenStore(path: string, cap = 16): MobileDeviceTokenStore {
  return store(
    () => {
      try {
        return JSON.parse(readFileSync(path, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
    (rows) => {
      const temp = `${path}.${crypto.randomUUID()}`;
      try {
        writeFileSync(temp, JSON.stringify(rows), { mode: 0o600, flag: "wx", flush: true });
        renameSync(temp, path);
        const directory = openSync(dirname(path), "r");
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
      } finally {
        rmSync(temp, { force: true });
      }
    },
    cap,
  );
}

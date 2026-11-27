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
import { deliveryEndpoint } from "./bytes.ts";
import { importPushKeys, type PushKeys } from "./push-encryption.ts";

export interface PushSubscription {
  readonly endpoint: string;
  readonly keys: PushKeys;
}

export interface PushRegistration extends PushSubscription {
  /** A new value on replacement, so an in-flight request cannot delete a replacement. */
  readonly registrationId: string;
}

export interface PushSubscriptions {
  list(userId: string): readonly PushRegistration[];
  put(
    userId: string,
    subscription: PushSubscription,
    options?: { replaceOldest: boolean },
  ): Promise<PushRegistration>;
  remove(userId: string, registrationId: string): void;
}

export class PushEndpointInUse extends Error {}

export const maxSubscriptions = 16;

type Row = PushRegistration & { userId: string };

/** Coordinator-local storage. The containing directory must be private to the coordinator. */
export function createFilePushSubscriptions(
  path: string,
  options: { loopbackTest?: boolean; publish?: typeof renameSync } = {},
): PushSubscriptions {
  function load(): Row[] {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  function save(rows: Row[]) {
    const temp = `${path}.${crypto.randomUUID()}.tmp`;
    const file = openSync(temp, "wx", 0o600);
    try {
      try {
        writeFileSync(file, JSON.stringify(rows));
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      (options.publish ?? renameSync)(temp, path);
      const directory = openSync(dirname(path), "r");
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    } finally {
      rmSync(temp, { force: true });
    }
  }

  return {
    list(userId) {
      return load()
        .filter((row) => row.userId === userId)
        .map(({ endpoint, keys, registrationId }) => ({ endpoint, keys, registrationId }));
    },
    async put(userId, subscription, policy) {
      if (!userId) throw new TypeError("A Web Push subscription requires a user");
      const endpoint = deliveryEndpoint(subscription.endpoint, options.loopbackTest).href;
      const keys = { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth };
      await importPushKeys(keys);

      // There is one coordinator writer. Read/modify/write is synchronous after validation.
      // One browser subscription belongs to one account, including on a shared browser.
      const registration = { endpoint, keys, registrationId: crypto.randomUUID() };
      const rows = load();
      if (rows.some((row) => row.endpoint === endpoint && row.userId !== userId))
        throw new PushEndpointInUse("Push endpoint is already registered");

      const own = rows.filter((row) => row.userId === userId && row.endpoint !== endpoint);
      if (own.length >= maxSubscriptions && !policy?.replaceOldest)
        throw new RangeError("Web Push subscription limit reached");
      save([
        ...rows.filter((row) => row.userId !== userId),
        ...own.slice(1 - maxSubscriptions),
        { ...registration, userId },
      ]);
      return registration;
    },
    remove(userId, registrationId) {
      const rows = load();
      const kept = rows.filter(
        (row) => row.userId !== userId || row.registrationId !== registrationId,
      );
      if (kept.length !== rows.length) save(kept);
    },
  };
}

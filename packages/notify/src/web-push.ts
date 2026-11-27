import { maxPushPlaintext } from "./aes128gcm.ts";
import { deliveryEndpoint, utf8 } from "./bytes.ts";
import type { DeliveryResult, NotificationTransport, Notifier } from "./contract.ts";
import { post, successful, transient } from "./http.ts";
import { encryptPushMessage } from "./push-encryption.ts";
import {
  maxSubscriptions,
  type PushRegistration,
  type PushSubscriptions,
} from "./push-subscriptions.ts";
import type { VapidSigner } from "./vapid.ts";

export function createWebPushNotifier(options: {
  subscriptions: PushSubscriptions;
  vapid: VapidSigner;
  transport: NotificationTransport;
  loopbackTest?: boolean;
}): Notifier {
  return {
    channel: "web_push",
    guarantee: "at_least_once",
    async deliver(notification, signal) {
      // Keep delivery details and identity behind the authenticated Inbox.
      const { userId, runId, itemId, kind } = notification;
      const message = utf8.encode(JSON.stringify({ runId, itemId, kind }));
      if (message.length > maxPushPlaintext)
        return { ok: false, error: { code: "push_too_large" }, retryable: false };

      let subscriptions: readonly PushRegistration[];
      try {
        subscriptions = options.subscriptions.list(userId);
      } catch {
        return { ok: false, error: { code: "push_store" }, retryable: true };
      }

      let result: DeliveryResult = { ok: true };
      for (const subscription of subscriptions.slice(0, maxSubscriptions)) {
        if (signal?.aborted) return { ok: false, error: { code: "aborted" }, retryable: false };
        const attempt = await send(subscription);
        if (!attempt.ok && (result.ok || attempt.retryable)) result = attempt;
      }
      return result;

      async function send(subscription: PushRegistration): Promise<DeliveryResult> {
        let endpoint: URL;
        let body: Uint8Array<ArrayBuffer>;
        let authorization: string;
        try {
          endpoint = deliveryEndpoint(subscription.endpoint, options.loopbackTest);
          body = await encryptPushMessage(message, subscription.keys);
          authorization = await options.vapid.authorization(endpoint.href);
        } catch {
          return { ok: false, error: { code: "push_configuration" }, retryable: false };
        }

        let status: number;
        try {
          status = await post(
            options.transport,
            endpoint,
            {
              authorization,
              "content-encoding": "aes128gcm",
              "content-type": "application/octet-stream",
              ttl: "60",
            },
            body,
            signal,
          );
        } catch {
          return signal?.aborted
            ? { ok: false, error: { code: "aborted" }, retryable: false }
            : { ok: false, error: { code: "push_transport" }, retryable: true };
        }

        if (status === 404 || status === 410) {
          try {
            options.subscriptions.remove(userId, subscription.registrationId);
          } catch {
            return { ok: false, error: { code: "push_store" }, retryable: true };
          }
          return { ok: true };
        }
        return successful(status)
          ? { ok: true }
          : { ok: false, error: { code: "push_http", status }, retryable: transient(status) };
      }
    },
  };
}

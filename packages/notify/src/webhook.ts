import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  EventEnvelope,
  RunCreatedPayload,
  RunStatusChangedPayload,
} from "@agentrail/contracts";
import { deliveryEndpoint, utf8 } from "./bytes.ts";
import type { DeliveryResult, NotificationTransport } from "./contract.ts";
import { post, successful, transient } from "./http.ts";
import { importWebhookKey, signWebhook, webhookIdPattern } from "./webhook-signature.ts";

const inProcessAttempts = 5;
const baseDelayMs = 1_000;

export interface WebhookDelivery {
  readonly id: string;
  /** Persist this exact serialized body alongside id for all attempts. */
  readonly body: string;
}

/** Project a validated log event in the transaction that queues its delivery. */
export function runWebhookDelivery(
  destinationId: string,
  event: Pick<EventEnvelope, "id" | "type" | "occurredAt" | "payload">,
): WebhookDelivery | undefined {
  let data: { runId: string; to: string; from?: string; reason?: string };
  switch (event.type) {
    case "run.created":
      data = { runId: (event.payload as RunCreatedPayload).runId, to: "queued" };
      break;
    case "run.status_changed": {
      const { runId, from, to, reason } = event.payload as RunStatusChangedPayload;
      data = { runId, from, to, ...(reason === undefined ? {} : { reason }) };
      break;
    }
    default:
      return undefined;
  }
  const digest = createHash("sha256")
    .update(JSON.stringify([destinationId, event.id]))
    .digest("base64url");
  return {
    id: `msg_${digest}`,
    body: JSON.stringify({ type: event.type, timestamp: event.occurredAt, data }),
  };
}

export interface WebhookClock {
  now(): number;
  sleep(delayMs: number, signal?: AbortSignal): Promise<void>;
}

export type WebhookAttemptResult =
  | { ok: true }
  | (Extract<DeliveryResult, { ok: false }> & { retryAfterMs?: number });

export interface WebhookSender {
  readonly guarantee: "at_least_once";
  /** One pre-recorded attempt. Schedule a retry only when the result gives a delay. */
  attempt(
    delivery: WebhookDelivery,
    number: number,
    signal?: AbortSignal,
  ): Promise<WebhookAttemptResult>;
  /** Run the retry loop in-process, recording each attempt before sending. */
  deliver(
    delivery: WebhookDelivery,
    recordAttempt: (number: number) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<DeliveryResult>;
}

const wallClock: WebhookClock = {
  now: Date.now,
  sleep: (delay, signal) => sleep(delay, undefined, signal ? { signal } : undefined),
};

export async function createWebhookSender(options: {
  endpoint: string;
  secret: Uint8Array;
  transport: NotificationTransport;
  loopbackTest?: boolean;
  clock?: WebhookClock;
}): Promise<WebhookSender> {
  const url = deliveryEndpoint(options.endpoint, options.loopbackTest);
  const key = await importWebhookKey(options.secret, "sign");
  const clock = options.clock ?? wallClock;
  const aborted = { ok: false, error: { code: "aborted" }, retryable: false } as const;

  async function attempt(
    delivery: WebhookDelivery,
    number: number,
    signal?: AbortSignal,
  ): Promise<WebhookAttemptResult> {
    if (!Number.isSafeInteger(number) || number < 1)
      return { ok: false, error: { code: "webhook_attempt_limit" }, retryable: false };
    if (!webhookIdPattern.test(delivery.id))
      return { ok: false, error: { code: "webhook_invalid_id" }, retryable: false };
    if (signal?.aborted) return aborted;

    const timestamp = Math.floor(clock.now() / 1000);
    const body = utf8.encode(delivery.body);
    let signature: string;
    try {
      signature = await signWebhook(key, delivery.id, timestamp, body);
    } catch {
      return { ok: false, error: { code: "webhook_signing" }, retryable: false };
    }

    const retryAfterMs = Math.min(60_000, baseDelayMs * 2 ** Math.min(number - 1, 6));
    function failure(code: string, retryable: boolean, status?: number): WebhookAttemptResult {
      return {
        ok: false,
        error: { code, ...(status === undefined ? {} : { status }) },
        retryable,
        ...(retryable ? { retryAfterMs } : {}),
      };
    }

    try {
      const status = await post(
        options.transport,
        url,
        {
          "content-type": "application/json",
          "webhook-id": delivery.id,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": signature,
          "idempotency-key": delivery.id,
        },
        body,
        signal,
      );
      return successful(status) ? { ok: true } : failure("webhook_http", transient(status), status);
    } catch {
      return signal?.aborted ? aborted : failure("webhook_transport", true);
    }
  }

  return {
    guarantee: "at_least_once",
    attempt,
    async deliver(delivery, recordAttempt, signal) {
      // Keep the same id and bytes even if a caller reuses or mutates its original object.
      const message = { ...delivery };
      for (let number = 1; ; number++) {
        if (signal?.aborted) return aborted;
        try {
          await recordAttempt(number);
        } catch {
          return { ok: false, error: { code: "webhook_attempt_record" }, retryable: false };
        }
        const result = await attempt(message, number, signal);
        if (result.ok || result.retryAfterMs === undefined) return result;
        if (number >= inProcessAttempts)
          return { ok: false, error: result.error, retryable: false };
        try {
          await clock.sleep(result.retryAfterMs, signal);
        } catch {
          return signal?.aborted
            ? aborted
            : { ok: false, error: { code: "webhook_retry_wait" }, retryable: false };
        }
      }
    },
  };
}

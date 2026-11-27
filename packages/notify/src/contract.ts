import type { InboxItemKind } from "@agentrail/contracts";
import type { EffectGuarantee } from "@agentrail/workflow";

export type NotificationChannel = "web_push" | "slack" | "teams";

/** Selects which channels to notify the owner on. Omit kinds to match every Inbox item. */
export interface NotificationRoute {
  readonly kinds?: readonly InboxItemKind[];
  readonly channels: readonly NotificationChannel[];
}

export interface Notification {
  readonly userId: string;
  readonly itemId: string;
  readonly runId: string;
  readonly kind: InboxItemKind;
}

export type DeliveryResult =
  | { ok: true }
  | { ok: false; error: { code: string; status?: number }; retryable: boolean };

export interface Notifier {
  readonly channel: NotificationChannel;
  readonly guarantee: EffectGuarantee;
  deliver(notification: Notification, signal?: AbortSignal): Promise<DeliveryResult>;
}

/** The composition root supplies an HTTP transport with its egress policy. */
export type NotificationTransport = (url: URL, request: RequestInit) => Promise<Response>;

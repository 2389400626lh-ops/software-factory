import type { InboxItemKind } from "@agentrail/contracts";
import type { EffectGuarantee } from "@agentrail/workflow";

export const notificationChannels = ["web_push", "slack", "mobile_push"] as const;
export type NotificationChannel = (typeof notificationChannels)[number];

/** Selects which channels to notify the recipients on. Omit kinds to match every Inbox item. */
export interface NotificationRoute {
  readonly kinds?: readonly InboxItemKind[];
  readonly channels: readonly NotificationChannel[];
}

export interface Notification {
  readonly ref?: string;
  readonly userId: string;
  readonly workspaceId?: string;
  readonly approvalId?: string;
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

/** Wave 3 must supply a transport that refuses private and reserved addresses after DNS
 * resolution and dials only the validated address, e.g. through factory-net. */
export type NotificationTransport = (url: URL, request: RequestInit) => Promise<Response>;

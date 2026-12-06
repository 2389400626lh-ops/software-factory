import type { InboxItem, Principal, PrincipalRef } from "@agentrail/contracts";
import type { DirectoryView } from "@agentrail/workflow";
import {
  type Notification,
  type NotificationChannel,
  type NotificationRoute,
  notificationChannels,
} from "./contract.ts";

export type RoutableInboxItem = Pick<InboxItem, "id" | "kind" | "run"> & {
  /** The recorded owner, or a role/group reference when the owner is a team assignment. */
  owner: Principal | PrincipalRef;
  assignees?: readonly Principal[];
  workflow?: InboxItem["workflow"];
  approval?: Pick<Extract<InboxItem, { kind: "approval" }>["approval"], "approving">;
};

function ownerIds(directory: DirectoryView, owner: RoutableInboxItem["owner"]): string[] {
  const reference = typeof owner === "string" ? owner : `${owner.kind}:${owner.id}`;
  const match = /^(user|role|team|group):([^:]+)$/.exec(reference);
  if (!match) return [];
  const [, kind, id] = match;
  // A recorded user is exact ownership. The directory's policy expansion of user:
  // can also match a current GitHub login, which is unsuitable for recorded owners.
  if (kind === "user" && id !== undefined && directory.mode === "team")
    return directory.user(id)?.status === "active" ? [id] : [];
  return (directory.expand(reference) ?? [])
    .filter((recipient) => recipient.kind === "user")
    .map((recipient) => recipient.id);
}

export function routeNotification(
  item: RoutableInboxItem,
  directory: DirectoryView,
  routes: readonly NotificationRoute[],
  privacy?: { restricted: boolean; requestRef?: string },
): { channel: NotificationChannel; notification: Notification }[] {
  const restricted =
    privacy?.restricted ||
    item.workflow?.name.startsWith("sre.") ||
    item.approval?.approving.some((a) => a.type.startsWith("sre/"));
  const ref = restricted ? privacy?.requestRef : undefined;
  if (restricted && (!ref || !REQUEST_REF.test(ref))) return [];
  const channels = new Set(
    routes
      .filter((route) => !route.kinds || route.kinds.includes(item.kind))
      .flatMap((route) => route.channels)
      .filter((channel) => notificationChannels.includes(channel)),
  );
  if (channels.size === 0) return [];
  const owners = item.assignees?.length ? item.assignees : [item.owner];
  const recipients = new Set(owners.flatMap((owner) => ownerIds(directory, owner)));
  return [...recipients].flatMap((userId) =>
    Array.from(channels, (channel) => ({
      channel,
      notification: {
        userId,
        itemId: ref ?? item.id,
        runId: ref ? "opaque" : item.run.id,
        kind: item.kind,
        ...(ref && { ref }),
      },
    })),
  );
}

const REQUEST_REF = /^sha256:[0-9a-f]{64}$/;

export interface OnCallEscalationNotice {
  readonly kind: "sre.oncall_escalation";
  readonly requestRef: string;
}

/** Route an opaque SRE on-call escalation reference to active recipients on allowed channels.
 * Never carries incident details, logs, or hypotheses; deduplicates once per requestRef. */
export function routeOnCallEscalation(
  escalation: OnCallEscalationNotice,
  target: RoutableInboxItem["owner"],
  directory: DirectoryView,
  channels: readonly NotificationChannel[],
  seen?: Set<string>,
): { channel: NotificationChannel; notification: Notification }[] {
  if (escalation.kind !== "sre.oncall_escalation" || !REQUEST_REF.test(escalation.requestRef))
    return [];
  const validChannels = [...new Set(channels.filter((c) => notificationChannels.includes(c)))];
  if (validChannels.length === 0) return [];
  const recipients = new Set(ownerIds(directory, target));
  if (recipients.size === 0) return [];
  if (seen) {
    if (seen.has(escalation.requestRef)) return [];
    seen.add(escalation.requestRef);
  }
  return [...recipients].flatMap((userId) =>
    validChannels.map((channel) => ({
      channel,
      notification: {
        userId,
        itemId: escalation.requestRef,
        ref: escalation.requestRef,
        runId: "opaque",
        kind: "approval",
      },
    })),
  );
}

export function routeRestrictedInbox(
  item: RoutableInboxItem,
  requestRef: string,
  directory: DirectoryView,
  routes: readonly NotificationRoute[],
) {
  return routeNotification(item, directory, routes, { restricted: true, requestRef });
}

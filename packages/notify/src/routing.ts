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
): { channel: NotificationChannel; notification: Notification }[] {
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
      notification: { userId, itemId: item.id, runId: item.run.id, kind: item.kind },
    })),
  );
}

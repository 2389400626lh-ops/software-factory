// Synthetic directory and Inbox fixtures following ADR-0015 and the v1beta1 Inbox schema.
import type { InboxItemKind, User } from "@agentrail/contracts";
import { directoryView, soloDirectory } from "@agentrail/directory";
import { describe, expect, it } from "vitest";
import { routeNotification } from "../src/index.ts";

const user = (id: string, roles: User["roles"], status: User["status"] = "active"): User => ({
  id,
  displayName: id,
  roles,
  status,
  identities: [],
});
const directory = directoryView({
  owner: "admin.user",
  users: [
    user("admin.user", ["admin"]),
    user("alice.user", ["maintainer"]),
    user("dev.user", ["approver"]),
    user("former.user", ["maintainer"], "deactivated"),
    {
      ...user("new.user", ["requester"]),
      identities: [{ kind: "github", id: 42, login: "old-requester" }],
    },
  ],
  groups: [
    { id: "platform/sre", displayName: "Platform SRE", members: ["alice.user", "former.user"] },
  ],
  bindings: [],
});
const item = {
  id: "blocked:run-1",
  kind: "blocked" as const,
  run: { id: "run-1", status: "blocked" as const },
};

describe("Inbox routing", () => {
  it("routes each Inbox kind to its exact owner", () => {
    const kinds: InboxItemKind[] = [
      "approval",
      "stale_approval",
      "question",
      "override_request",
      "inconclusive",
      "blocked",
      "returned",
    ];
    for (const kind of kinds) {
      expect(
        routeNotification({ ...item, kind, owner: { kind: "user", id: "dev.user" } }, directory, [
          { kinds: [kind], channels: ["web_push"] },
        ]),
      ).toEqual([
        {
          channel: "web_push",
          notification: { userId: "dev.user", itemId: item.id, kind, runId: "run-1" },
        },
      ]);
    }
  });

  it("expands role owners using implied roles and active users", () => {
    const routes = routeNotification({ ...item, owner: "role:maintainer" }, directory, [
      { channels: ["web_push", "slack"] },
      { kinds: ["blocked"], channels: ["web_push"] },
      { kinds: ["question"], channels: ["teams"] },
    ]);
    expect(routes.map(({ channel, notification }) => [notification.userId, channel])).toEqual([
      ["admin.user", "web_push"],
      ["admin.user", "slack"],
      ["alice.user", "web_push"],
      ["alice.user", "slack"],
    ]);
  });

  it("expands group references and recorded team owners", () => {
    for (const owner of ["group:platform/sre", { kind: "team" as const, id: "platform/sre" }]) {
      const routes = routeNotification({ ...item, owner }, directory, [{ channels: ["web_push"] }]);
      expect(routes.map((route) => route.notification.userId)).toEqual(["alice.user"]);
    }
  });

  it("does not redirect historical requester logins to another user", () => {
    for (const id of ["old-requester", "former.user"]) {
      expect(
        routeNotification({ ...item, owner: { kind: "user", id } }, directory, [
          { channels: ["web_push"] },
        ]),
      ).toEqual([]);
    }
  });

  it("keeps direct user routing in solo mode", () => {
    const owner = { kind: "user" as const, id: "local-owner" };
    expect(
      routeNotification({ ...item, owner }, soloDirectory(owner), [{ channels: ["web_push"] }]).map(
        (route) => route.notification.userId,
      ),
    ).toEqual(["local-owner"]);
  });
});

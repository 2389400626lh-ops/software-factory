// Synthetic directory and Inbox fixtures following ADR-0015 and the v1beta1 Inbox schema.
import type { InboxItemKind, User } from "@agentrail/contracts";
import { directoryView, soloDirectory } from "@agentrail/directory";
import { createProjection, toEvents } from "@agentrail/server";
import { describe, expect, it } from "vitest";
import { demoAgent } from "../../server/src/demo-agent.ts";
import {
  type NotificationChannel,
  routeNotification,
  routeOnCallEscalation,
  routeRestrictedInbox,
} from "../src/index.ts";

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
  it("routes one notification to each active projected approver", () => {
    const eligible = ["alice.user", "dev.user", "admin.user"].map((id) => ({
      kind: "user" as const,
      id,
    }));
    const owner = { kind: "user" as const, id: "alice.user" };
    const now = 1700000000000;
    const { seed, live } = demoAgent(now, owner);
    const p = createProjection({ owner, now: () => now });
    for (const event of toEvents([...seed, ...live.map((f) => ({ ...f, at: now }))])) {
      p.apply(
        event.type === "approval.requested"
          ? {
              ...event,
              payload: {
                ...event.payload,
                quorum: [{ group: "reviewers", required: 1, eligible }],
              },
            }
          : event,
      );
    }
    const approval = p.inbox().find((item) => item.kind === "approval");
    if (!approval) throw new Error("Expected an approval");
    expect(approval.assignees).toEqual(eligible);
    const routes = [{ channels: ["web_push"] as const }];
    for (const row of [approval, { ...approval, assignees: [...eligible, owner] }]) {
      expect(routeNotification(row, directory, routes).map((r) => r.notification.userId)).toEqual(
        eligible.map((u) => u.id),
      );
    }
    expect(routeNotification({ ...approval, assignees: [] }, directory, routes)).toHaveLength(1);
  });

  it("skips unimplemented Teams routes from persisted configuration", () => {
    const channels: NotificationChannel[] = JSON.parse('["teams","slack"]');
    const routed = routeNotification({ ...item, owner: "user:dev.user" }, directory, [
      { channels },
    ]);
    expect(routed.map((route) => route.channel)).toEqual(["slack"]);
  });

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
      { kinds: ["question"], channels: ["slack"] },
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

  it("routes opaque SRE on-call escalation notices once per requestRef to active recipients only", () => {
    const requestRef = `sha256:${"a".repeat(64)}`;
    const seen = new Set<string>();
    const first = routeOnCallEscalation(
      { kind: "sre.oncall_escalation", requestRef },
      "group:platform/sre",
      directory,
      ["slack", "mobile_push"],
      seen,
    );
    expect(first).toEqual([
      {
        channel: "slack",
        notification: {
          userId: "alice.user",
          itemId: requestRef,
          ref: requestRef,
          runId: "opaque",
          kind: "approval",
        },
      },
      {
        channel: "mobile_push",
        notification: {
          userId: "alice.user",
          itemId: requestRef,
          ref: requestRef,
          runId: "opaque",
          kind: "approval",
        },
      },
    ]);
    // Duplicate escalation for the same requestRef is suppressed.
    expect(
      routeOnCallEscalation(
        { kind: "sre.oncall_escalation", requestRef },
        "group:platform/sre",
        directory,
        ["slack", "mobile_push"],
        seen,
      ),
    ).toEqual([]);
    // Malformed requestRef is refused.
    expect(
      routeOnCallEscalation(
        { kind: "sre.oncall_escalation", requestRef: "not-a-digest" },
        "group:platform/sre",
        directory,
        ["slack"],
        seen,
      ),
    ).toEqual([]);
  });
});

it("routes a restricted child question using only its reference", () => {
  const ref = `sha256:${"b".repeat(64)}`;
  const child = { ...item, kind: "question" as const, owner: "user:alice.user" as const };
  const routes = [{ channels: ["web_push" as const] }];
  expect(routeRestrictedInbox(child, ref, directory, routes)).toEqual([
    {
      channel: "web_push",
      notification: { kind: "question", userId: "alice.user", ref, itemId: ref, runId: "opaque" },
    },
  ]);
  expect(
    routeNotification(
      { ...child, workflow: { name: "sre.investigate", version: 1 } },
      directory,
      routes,
    ),
  ).toEqual([]);
});

// Synthetic directory and policies following ADR-0019 §2.
import { composeDomains, engine } from "@agentrail/core";
import { digestOf, memoryStore } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { directoryDomain } from "../src/domain.ts";
import { policyDomain } from "../src/policy.ts";

it("serializes policy writers with the current directory and replays exactly the accepted changes", async () => {
  const store = memoryStore();
  const core = engine(
    store,
    "coord",
    composeDomains([
      { prefix: "directory", domain: directoryDomain() },
      { prefix: "team_policy", domain: policyDomain() },
    ]),
  );
  const owner = { kind: "user", id: "sam.owner" } as const;
  const second = { kind: "user", id: "lee.admin" } as const;
  const socket = { kind: "owner_socket" } as const;
  const identity = { kind: "github", login: "lee", id: 2 } as const;
  const directory = (body: import("@agentrail/core").Json) =>
    core.handle({ key: crypto.randomUUID(), stream: "directory", actor: owner, body });
  await directory({
    kind: "initialize",
    id: owner.id,
    github: { kind: "github", login: "sam", id: 1 },
    authenticatedBy: socket,
  });
  await directory({
    kind: "add_user",
    user: { id: second.id, roles: ["admin"], identities: [identity] },
    authenticatedBy: socket,
  });
  const policy = { apiVersion: "factory/v1beta1", kind: "TeamPolicy", spec: {} };
  const command = (expect: number, description: string) => ({
    stream: "team_policy",
    key: crypto.randomUUID(),
    actor: owner,
    body: {
      kind: "set_team_policy",
      expect,
      policy: { ...policy, description },
      authenticatedBy: socket,
    },
  });
  const a = command(0, "first"),
    b = command(0, "second");
  const race = await Promise.allSettled([
    core.handle(a),
    core.handle({ ...b, actor: second, body: { ...b.body, authenticatedBy: identity } }),
  ]);
  expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(race.find((r) => r.status === "rejected")?.reason).toMatchObject({
    code: "stale_policy",
    current: { version: 1 },
  });
  const winner = race[0]?.status === "fulfilled" ? a : b;
  const same = command(1, winner.body.policy.description);
  expect(await core.handle(same)).toMatchObject({ ok: true, ids: [] });
  const update = command(1, "replacement");
  await expect(core.handle({ ...update, actor: second })).rejects.toThrow("role_required");
  await directory({ kind: "set_roles", id: second.id, roles: ["viewer"], authenticatedBy: socket });
  await expect(
    core.handle({ ...update, actor: second, body: { ...update.body, authenticatedBy: identity } }),
  ).rejects.toThrow("role_required");
  for (const spec of [
    { unknown: true },
    { floors: { gates: Array(2).fill({ kind: "command", enforcement: "advisory" }) } },
    // P2-R1 M8: a never_auto pattern the decider's matcher can't use (too many expansions).
    { floors: { never_auto: { paths: ["docs/**", `${"{one,two}/".repeat(10)}*.md`] } } },
  ]) {
    await expect(
      core.handle({ ...update, body: { ...update.body, policy: { ...policy, spec } } }),
    ).rejects.toMatchObject({ code: "invalid_policy", problems: expect.any(Array) });
  }
  await core.handle({ ...update, body: { ...update.body, reason: "after review" } });
  const events = await store.transaction((tx) => tx.history());
  expect(events.at(-1)).toMatchObject({
    stream: "team_policy",
    actor: owner,
    type: "team_policy.set",
    payload: {
      version: 2,
      digest: digestOf(update.body.policy),
      previousDigest: digestOf(winner.body.policy),
      reason: "after review",
    },
  });
  expect((await core.projections("run:example")).teamPolicy).toMatchObject({
    version: 2,
    setBy: owner,
  });
  expect((await core.replay()).matches).toBe(true);
  await store.close();
});

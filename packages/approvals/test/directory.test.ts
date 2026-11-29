import type { Identity } from "@agentrail/contracts";
import {
  type DirectorySnapshot,
  decideDirectory,
  directoryView,
  foldDirectory,
  soloDirectory,
  type TeamCommand,
} from "@agentrail/directory";
import { expect, it } from "vitest";
import {
  approvalPolicies,
  assignSeats,
  decisionFromGitHubReview,
  openedState,
} from "../src/index.ts";
import { decision, input, parties, user } from "./fixture.ts";
import { legacyRolePolicy } from "./fixtures/legacy-role.ts";

const owner = user("owner.admin");
function apply(state: DirectorySnapshot | null, cmd: TeamCommand, at = "2026-11-25T01:00:00Z") {
  const result = decideDirectory(state, cmd);
  if (!result.ok || !result.facts[0]) throw Error("unexpected directory refusal");
  return foldDirectory(state, result.facts[0], at);
}
function team() {
  let s = apply(null, {
    kind: "initialize",
    id: owner.id,
    github: { kind: "github", login: "owner", id: 10 },
  });
  for (const [id, role] of [
    ["priya.dev", "approver"],
    ["sam.ops", "maintainer"],
    ["bob.dev", "viewer"],
  ] as const)
    s = apply(s, {
      kind: "add_user",
      user: {
        id,
        roles: [role],
        identities: [
          {
            kind: "github",
            login: id.split(".")[0] as string,
            id: id === "bob.dev" ? 12 : id === "sam.ops" ? 21 : 20,
          },
        ],
      },
    });
  return s;
}
it("preserves the Phase 1 fallback from an unresolved role to the solo owner", () => {
  for (const directory of [undefined, soloDirectory(owner)]) {
    const policies = approvalPolicies(directory ? { directory } : {});
    const result = policies.open(input(legacyRolePolicy, { resolverInputs: { owner } }));
    expect(result).toMatchObject({ ok: true, value: { quorum: [{ eligible: [owner] }] } });
    if (result.ok) expect(result.value.notes?.join(" ")).toContain("roles can't be resolved yet");
  }
});

it("drops a code owner without approval rights before falling back to active role holders", () => {
  const directory = directoryView(team());
  const result = approvalPolicies({ directory }).open(
    input(legacyRolePolicy, {
      resolverInputs: { owner, codeowners: "* @bob", changedPaths: ["doc"] },
    }),
  );
  expect(result).toMatchObject({
    ok: true,
    value: { quorum: [{ eligible: [owner, user("priya.dev"), user("sam.ops")] }] },
  });
  if (result.ok)
    expect(result.value.notes?.join(" ")).toContain("bob is a code owner but has no approver role");
  const byRole = approvalPolicies().open(
    input(
      { approvers: { static: ["role:approver"] } },
      { resolverInputs: { owner, roles: { approver: [owner] } } },
    ),
  );
  expect(byRole).toMatchObject({ ok: true, value: { quorum: [{ eligible: [owner] }] } });
});

it("excludes both holders after a move for each party, even on an already opened approval", () => {
  let s = team();
  const identity: Identity = { kind: "github", login: "legacy", id: 37 };
  const legacy = directoryView(s).resolve(identity);
  for (const id of ["priya.dev", "sam.ops"]) {
    s = apply(s, { kind: "bind_identity", id, identity });
    s = apply(s, { kind: "unbind_identity", id, identity }, "2026-11-25T02:00:00Z");
  }
  expect(s.bindings.filter((b) => b.identity.kind === "github" && b.identity.id === 37)).toEqual(
    ["priya.dev", "sam.ops"].map((id) => ({
      id,
      identity,
      from: "2026-11-25T01:00:00Z",
      until: "2026-11-25T02:00:00Z",
    })),
  );
  const policies = approvalPolicies({ directory: directoryView(s) });
  for (const key of ["requester", "initiator", "agent", "lastPusher"] as const) {
    const req = input(
      { approvers: { static: ["role:approver"] } },
      {
        parties: { ...parties, [key]: key === "agent" ? { kind: "bot", id: "LEGACY" } : legacy },
        resolverInputs: { owner },
      },
    );
    expect(policies.open(req)).toMatchObject({
      ok: true,
      value: { quorum: [{ eligible: [owner] }] },
    });
    const initial = approvalPolicies({ directory: directoryView(team()) }).open(req);
    if (!initial.ok) throw Error(initial.error.message);
    for (const id of ["priya.dev", "sam.ops"])
      expect(
        policies.decide(
          openedState(req.approvalId, req.bindsTo, initial.value),
          {
            ...decision(id),
            authenticatedBy: {
              kind: "github",
              login: id.split(".")[0] as string,
              id: id === "sam.ops" ? 21 : 20,
            },
          },
          req.parties,
        ),
      ).toMatchObject({ accepted: false, code: "excluded" });
  }
});

it("checks current roles on decisions and maps reviews by stable account id", () => {
  let s = team();
  const req = input({ approvers: { static: ["role:approver"] } }, { resolverInputs: { owner } });
  const opened = approvalPolicies({ directory: directoryView(s) }).open(req);
  if (!opened.ok) throw Error(opened.error.message);
  s = apply(s, { kind: "set_roles", id: "priya.dev", roles: ["viewer"] });
  const directory = directoryView(s);
  const result = approvalPolicies({ directory }).decide(
    openedState(req.approvalId, req.bindsTo, opened.value),
    { ...decision("priya.dev"), authenticatedBy: { kind: "github", login: "priya", id: 20 } },
    req.parties,
  );
  expect(result).toMatchObject({ accepted: false, code: "not_eligible" });
  const review = { id: 1, user: { login: "owner", id: 99 }, state: "APPROVED", commit_id: "aaaa" };
  const context = {
    approvalId: req.approvalId,
    bindsTo: req.bindsTo.slice(0, 1),
    change: { headSha: "aaaa" },
    directory,
    receivedAt: req.now,
  };
  expect(decisionFromGitHubReview(review, context)).toMatchObject({
    kind: "decision",
    decision: { actor: user("owner") },
  });
  expect(
    decisionFromGitHubReview({ ...review, user: { login: "renamed", id: 10 } }, context),
  ).toMatchObject({ kind: "decision", decision: { actor: owner } });
});

it("finds a valid quorum even when the first candidate shares historical identities with both others", () => {
  let s = team();
  for (const id of ["priya.dev", "sam.ops"]) {
    const identity: Identity = {
      kind: "slack",
      team: "TACME",
      user: id === "priya.dev" ? "UPRIYA" : "USAM",
    };
    s = apply(s, { kind: "bind_identity", id: owner.id, identity });
    s = apply(s, { kind: "unbind_identity", id: owner.id, identity });
    s = apply(s, { kind: "bind_identity", id, identity });
  }
  const actors = [owner, user("priya.dev"), user("sam.ops")];
  expect(
    assignSeats([{ group: "review", required: 2, eligible: actors }], actors, directoryView(s))
      .filled,
  ).toBe(2);
});

it("requires a requester bound at intake for cross-channel separation of duties", () => {
  const slack: Identity = { kind: "slack", team: "TACME", user: "USAM" };
  const s = apply(team(), { kind: "bind_identity", id: "sam.ops", identity: slack });
  const policies = approvalPolicies({ directory: directoryView(s) });
  function vote(requester: string, channel: "github_review" | "slack", proof: Identity) {
    const req = input(
      { approvers: { static: ["role:approver"] } },
      { parties: { ...parties, requester: user(requester) }, resolverInputs: { owner } },
    );
    const opened = policies.open(req);
    if (!opened.ok) throw Error(opened.error.message);
    return policies.decide(
      openedState(req.approvalId, req.bindsTo, opened.value),
      { ...decision("sam.ops", { channel }), authenticatedBy: proof },
      req.parties,
    );
  }
  expect(vote("legacy", "slack", slack)).toMatchObject({ accepted: false, code: "not_eligible" });
  expect(vote("legacy", "github_review", { kind: "github", login: "sam", id: 21 })).toMatchObject({
    accepted: true,
  });
  expect(vote("priya.dev", "slack", slack)).toMatchObject({ accepted: true });
  expect(
    vote("priya.dev", "slack", { kind: "slack", team: "TACME", user: "UOTHER" }),
  ).toMatchObject({ accepted: false, code: "not_eligible" });
  expect(
    vote("renamed", "github_review", { kind: "github", login: "renamed", id: 21 }),
  ).toMatchObject({ accepted: false, code: "excluded" });
  expect(
    policies.open(
      input(
        { approvers: { static: ["role:approver"] }, channels: ["slack"] },
        { resolverInputs: { owner } },
      ),
    ),
  ).toMatchObject({ ok: false, error: { code: "approval_unsatisfiable" } });
});

it("lets a human approve a system request on a restricted channel", () => {
  const policies = approvalPolicies({ directory: directoryView(team()) });
  const req = input(
    { approvers: { static: ["role:approver"] }, channels: ["web"] },
    {
      parties: { ...parties, requester: { kind: "system", id: "schedule" } },
      resolverInputs: { owner },
    },
  );
  const opened = policies.open(req);
  if (!opened.ok) throw Error(opened.error.message);
  expect(
    policies.decide(
      openedState(req.approvalId, req.bindsTo, opened.value),
      { ...decision(owner), authenticatedBy: { kind: "owner_socket" } },
      req.parties,
    ),
  ).toMatchObject({ accepted: true, state: { status: "satisfied" } });
});
it("lets the exact authenticated unbound GitHub requester withdraw", () => {
  const policies = approvalPolicies({ directory: directoryView(team()) });
  const req = input({ approvers: { static: ["role:approver"] } }, { resolverInputs: { owner } });
  const opened = policies.open(req);
  if (!opened.ok) throw Error(opened.error.message);
  const state = openedState(req.approvalId, req.bindsTo, opened.value);
  for (const login of ["alice", "other"]) {
    expect(
      policies.decide(
        state,
        {
          ...decision(login, {
            channel: "github_review",
            decision: "reject",
            comment: "Withdrawing the request",
          }),
          authenticatedBy: { kind: "github", login, id: 42 },
        },
        req.parties,
      ).accepted,
    ).toBe(login === "alice");
  }
});

it("excludes a controller across a historical Slack rebind and an independent GitHub login", () => {
  const slack: Identity = { kind: "slack", team: "TACME", user: "UMOVED" };
  let s = apply(team(), { kind: "bind_identity", id: "priya.dev", identity: slack });
  s = apply(s, { kind: "unbind_identity", id: "priya.dev", identity: slack });
  s = apply(s, { kind: "bind_identity", id: "sam.ops", identity: slack });
  const policies = approvalPolicies({ directory: directoryView(s) });
  const req = input(
    { exclude: [], approvers: { static: ["role:approver"] } },
    { resolverInputs: { owner } },
  );
  const opened = policies.open(req);
  if (!opened.ok) throw Error(opened.error.message);
  const people = { ...req.parties, contributors: [user("priya.dev")] };
  const state = openedState(req.approvalId, req.bindsTo, opened.value);
  const github = { kind: "github", login: "sam", id: 21 } as const;
  for (const [channel, proof] of [
    ["web", github],
    ["slack", slack],
    ["github_review", github],
  ] as const)
    expect(
      policies.decide(
        state,
        { ...decision("sam.ops", { channel }), authenticatedBy: proof },
        people,
      ),
    ).toMatchObject({ accepted: false, code: "excluded" });
});

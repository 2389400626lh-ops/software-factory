import { describe, expect, it } from "vitest";
import { openedState, quorumMet } from "../src/index.ts";
import {
  bindsTo,
  decideAll,
  decision,
  hash,
  NOW,
  opened,
  parties,
  policies,
  state,
  user,
} from "./fixture.ts";

function refusal(...args: Parameters<typeof policies.decide>) {
  const verdict = policies.decide(...args);
  return verdict.accepted ? "accepted" : verdict.code;
}

describe("decide: refusals", () => {
  const s = state();

  it("refuses an actor who is not an eligible approver", () => {
    expect(refusal(s, decision("mallory"), parties)).toBe("not_eligible");
    expect(refusal(s, decision({ kind: "team", id: "bob" }), parties)).toBe("not_eligible");
  });

  it("refuses an excluded party, even one listed as an approver", () => {
    const listed = state({ approvers: { static: ["user:bob", "user:alice"] } });
    expect(refusal(listed, decision("alice"), parties)).toBe("excluded");
    expect(refusal(listed, decision("ALICE"), parties)).toBe("excluded");
    expect(refusal(listed, decision({ kind: "bot", id: "factory-bot" }), parties)).toBe("excluded");
  });

  it("re-checks exclusions against the parties at decision time", () => {
    expect(refusal(s, decision("bob"), { ...parties, lastPusher: user("bob") })).toBe("excluded");
  });

  it("refuses bindings that differ from the approval's", () => {
    const other = [{ name: "change", hash: hash("c") }, bindsTo[1] ?? bindsTo[0]];
    expect(refusal(s, decision("bob", { bindsTo: other as typeof bindsTo }), parties)).toBe(
      "stale_binding",
    );
    expect(refusal(s, decision("bob", { bindsTo: bindsTo.slice(0, 1) }), parties)).toBe(
      "stale_binding",
    );
    expect(refusal(s, decision("bob", { approvalId: "apr_2" }), parties)).toBe("stale_binding");
    // Order doesn't matter.
    expect(refusal(s, decision("bob", { bindsTo: [...bindsTo].reverse() }), parties)).toBe(
      "accepted",
    );
  });

  it("refuses a second decision by the same actor", () => {
    const two = state({ count: 2 });
    const after = decideAll(two, [decision("bob")]);
    expect(refusal(after, decision("bob"), parties)).toBe("already_decided");
    expect(refusal(after, decision("Bob", { decision: "reject", comment: "no" }), parties)).toBe(
      "already_decided",
    );
  });

  it("refuses decisions on a closed or expired approval", () => {
    const closed = decideAll(s, [decision("bob")]);
    expect(closed.status).toBe("satisfied");
    expect(refusal(closed, decision("carol"), parties)).toBe("not_open");
    const expiring = state({ timeout: { expire_after: "1h" } });
    expect(refusal(expiring, decision("bob", { at: NOW + 3_600_000 }), parties)).toBe("not_open");
    expect(refusal(expiring, decision("bob", { at: NOW + 3_599_999 }), parties)).toBe("accepted");
  });

  it("requires a comment for request_changes and reject", () => {
    for (const d of ["request_changes", "reject"] as const) {
      expect(refusal(s, decision("bob", { decision: d }), parties)).toBe("comment_required");
      expect(refusal(s, decision("bob", { decision: d, comment: "  " }), parties)).toBe(
        "comment_required",
      );
    }
  });

  it("refuses the factory's own account under its person-shaped alias, even unlisted in exclude", () => {
    // A token acting as a person shows the factory as bot:<login>; its reviews arrive as user:<login>.
    const asPerson = { ...parties, agent: { kind: "bot" as const, id: "Svc-Account" } };
    const listed = state(
      { approvers: { static: ["user:bob", "user:svc-account"] }, exclude: ["requester"] },
      { parties: asPerson },
    );
    expect(listed.opened.quorum[0]?.eligible).toEqual([user("bob")]);
    expect(refusal(listed, decision("svc-account"), asPerson)).toBe("excluded");
  });

  it("requires a written reason to approve when the policy says so", () => {
    const strict = state({ require: { reason: true } });
    expect(refusal(strict, decision("bob"), parties)).toBe("comment_required");
    expect(refusal(strict, decision("bob", { comment: " " }), parties)).toBe("comment_required");
    expect(refusal(strict, decision("bob", { comment: "Read the diff." }), parties)).toBe(
      "accepted",
    );
  });

  it("refuses decisions and channels the policy doesn't offer", () => {
    expect(
      refusal(
        s,
        decision("bob", { decision: "edit", editedArtifact: { name: "change", hash: hash("e") } }),
        parties,
      ),
    ).toBe("not_eligible");
    const webOnly = state({ channels: ["web"] });
    expect(refusal(webOnly, decision("bob", { channel: "slack" }), parties)).toBe("not_eligible");
    const edits = state({ decisions: ["approve", "edit"] });
    expect(refusal(edits, decision("bob", { decision: "edit" }), parties)).toBe("not_eligible");
  });
});

describe("decide: outcomes", () => {
  it("satisfies when every group has its count from distinct actors", () => {
    const s = state({
      quorum: [
        { name: "owners", approvers: { static: ["user:bob", "user:carol", "user:dee"] }, count: 2 },
        { name: "security", approvers: { static: ["user:carol", "user:sam"] }, count: 1 },
      ],
    });
    const a = policies.decide(s, decision("carol"), parties);
    expect(a.accepted && !a.closed).toBe(true);
    const b = policies.decide(a.accepted ? a.state : s, decision("dee"), parties);
    expect(b.accepted && !b.closed).toBe(true);
    // carol can count toward either group: the matching moves her to security when bob arrives.
    const c = policies.decide(b.accepted ? b.state : s, decision("bob"), parties);
    expect(c.accepted && c.closed).toBe("satisfied");
    expect(c.accepted && c.state.status).toBe("satisfied");
  });

  it("does not let one person fill two groups", () => {
    const s = state({
      quorum: [
        { name: "one", approvers: { static: ["user:carol", "user:bob"] }, count: 1 },
        { name: "two", approvers: { static: ["user:carol", "user:dee"] }, count: 1 },
      ],
    });
    const after = decideAll(s, [decision("carol")]);
    expect(after.status).toBe("open");
    expect(quorumMet(after)).toBe(false);
  });

  it("closes at once on request_changes or reject", () => {
    const s = state({ count: 2 });
    const changes = policies.decide(
      s,
      decision("bob", { decision: "request_changes", comment: "fix" }),
      parties,
    );
    expect(changes.accepted && changes.closed).toBe("changes_requested");
    expect(changes.accepted && changes.state.decisions[0]?.comment).toBe("fix");
    const rejected = policies.decide(
      s,
      decision("bob", { decision: "reject", comment: "no" }),
      parties,
    );
    expect(rejected.accepted && rejected.state.status).toBe("rejected");
  });

  it("counts an edit as an approval when the policy offers it", () => {
    const s = state({ decisions: ["approve", "edit"] });
    const v = policies.decide(
      s,
      decision("bob", { decision: "edit", editedArtifact: { name: "change", hash: hash("e") } }),
      parties,
    );
    expect(v.accepted && v.closed).toBe("satisfied");
  });

  it("records respond without deciding, any number of times", () => {
    const s = decideAll(state(), [
      decision("bob", { decision: "respond", comment: "looking" }),
      decision("bob", { decision: "respond", comment: "still looking" }),
    ]);
    expect(s.status).toBe("open");
    expect(decideAll(s, [decision("bob")]).status).toBe("satisfied");
  });

  it("asks sequential groups in order", () => {
    const s = state({
      order: "sequential",
      quorum: [
        { name: "lead", approvers: { static: ["user:bob"] }, count: 1 },
        { name: "security", approvers: { static: ["user:sam"] }, count: 1 },
      ],
    });
    expect(refusal(s, decision("sam"), parties)).toBe("not_eligible");
    const first = decideAll(s, [decision("bob")]);
    expect(first.decisions[0]?.group).toBe("lead");
    const done = policies.decide(first, decision("sam"), parties);
    expect(done.accepted && done.closed).toBe("satisfied");
    expect(done.accepted && done.state.decisions[1]?.group).toBe("security");
  });

  it("doesn't strand a later sequential group when someone needed there approves early", () => {
    // ann approves while `first` is up; she is the only one who can fill `second`, so eve's
    // approval must still count for `first` and ann moves to `second`.
    const s = state({
      order: "sequential",
      quorum: [
        { name: "first", approvers: { static: ["user:ann", "user:eve"] }, count: 1 },
        { name: "second", approvers: { static: ["user:ann"] }, count: 1 },
        { name: "third", approvers: { static: ["user:sam"] }, count: 1 },
      ],
    });
    const early = decideAll(s, [decision("ann")]);
    expect(refusal(early, decision("sam"), parties)).toBe("not_eligible");
    const both = decideAll(early, [decision("eve")]);
    expect(both.decisions.map((d) => d.group)).toEqual(["first", "first"]);
    const done = policies.decide(both, decision("sam"), parties);
    expect(done.accepted && done.closed).toBe("satisfied");
  });

  it("works on a state without the detail fields, from ApprovalOpened alone", () => {
    const { quorum, excluded, timers } = opened();
    const bare = openedState("apr_1", bindsTo, { quorum, excluded, timers });
    expect(refusal(bare, decision("alice"), parties)).toBe("excluded");
    expect(refusal(bare, decision("bob"), parties)).toBe("accepted");
  });
});

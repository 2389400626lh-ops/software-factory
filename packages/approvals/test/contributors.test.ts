import { expect, it } from "vitest";
import { decision, input, opened, parties, policies, state, user } from "./fixture.ts";

it("excludes both past controllers and a fallback owner even if a custom policy excludes nobody", () => {
  const people = { ...parties, contributors: [user("BOB"), user("owner")] };
  const policy = { exclude: [], approvers: { static: ["user:bob", "user:owner", "user:carol"] } };
  const a = opened(policy, {
    parties: people,
    autonomy: { mode: "auto", scope: { tiers: ["low"] }, work: { risk: "low" } },
  });
  expect(a.quorum[0]?.eligible).toEqual([user("carol")]);
  expect(a.autoApprove).toBeUndefined();
  expect(
    policies.open(
      input(
        { exclude: [], approvers: { resolver: "codeowners", fallback: "user:bob" } },
        { parties: people },
      ),
    ).ok,
  ).toBe(false);
  for (const channel of ["github_review", "slack", "web"] as const)
    expect(policies.decide(state(policy), decision("bob", { channel }), people)).toMatchObject({
      accepted: false,
      code: "excluded",
    });
});
it("recomputes quorum when a voter later takes control", () => {
  const open = state({ count: 2, exclude: [] });
  const first = policies.decide(open, decision("bob"), parties);
  if (!first.accepted) throw Error(first.message);
  expect(
    policies.decide(first.state, decision("carol"), { ...parties, contributors: [user("Bob")] }),
  ).toMatchObject({ accepted: true, state: { status: "open" } });
});

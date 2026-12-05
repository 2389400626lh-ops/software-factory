import type { Principal } from "@agentrail/contracts";
import { describe, expect, it, vi } from "vitest";
import { approvalPolicies, type CelPredicate, MAX_REMINDERS } from "../src/index.ts";
import { bot, input, NOW, opened, parties, policies, user } from "./fixture.ts";

const team = (...ids: string[]): Principal[] => ids.map(user);
const codeowners = "* @dana\n/docs/ @org/writers\n";

function openError(...args: Parameters<typeof input>) {
  const result = policies.open(input(...args));
  if (result.ok) throw Error("expected an error");
  return result.error;
}

describe("open: resolvers", () => {
  it("resolves a static list, expanding teams and dropping non-users", () => {
    const o = opened(
      { approvers: { static: ["user:bob", "team:platform", "user:Bob"] } },
      {
        resolverInputs: {
          owner: user("owner"),
          teams: { platform: [user("carol"), { kind: "bot", id: "ci" }] },
        },
      },
    );
    expect(o.quorum).toEqual([{ group: "approvers", required: 1, eligible: team("bob", "carol") }]);
  });

  it("resolves CODEOWNERS for the changed paths, with teams from resolverInputs", () => {
    const o = opened(
      { approvers: { resolver: "codeowners" } },
      {
        resolverInputs: {
          owner: user("owner"),
          codeowners,
          changedPaths: ["src/a.ts", "docs/guide.md"],
          teams: { "org/writers": team("wren") },
        },
      },
    );
    expect(o.quorum[0]?.eligible).toEqual(team("dana", "wren"));
  });

  it("resolves the requester resolver when the policy doesn't exclude the requester", () => {
    const o = opened({ approvers: { resolver: "requester" }, exclude: ["agent"] });
    expect(o.quorum[0]?.eligible).toEqual([user("alice")]);
    expect(o.excluded).toEqual([bot]);
  });

  it("resolves the team resolver from `with.team`", () => {
    const o = opened(
      { approvers: { resolver: "team", with: { team: "platform" } } },
      { resolverInputs: { owner: user("owner"), teams: { platform: team("pat", "alice") } } },
    );
    expect(o.quorum[0]?.eligible).toEqual([user("pat")]);
    expect(openError({ approvers: { resolver: "team" } }).code).toBe("invalid_policy");
  });

  it("refuses resolvers it doesn't implement", () => {
    expect(openError({ approvers: { resolver: "oncall" } }).code).toBe("unsupported_resolver");
  });

  it("falls back to `fallback`, then to the owner, when a resolver leaves nobody eligible", () => {
    const fallback = opened({ approvers: { resolver: "codeowners", fallback: "user:frank" } });
    expect(fallback.quorum[0]?.eligible).toEqual([user("frank")]);
    expect(fallback.notes).toEqual(["group approvers: no CODEOWNERS file was supplied"]);

    // CODEOWNERS names only the requester (excluded), and the fallback team is unknown.
    const owner = opened(
      { approvers: { resolver: "codeowners", fallback: "team:nobody" } },
      { resolverInputs: { owner: user("owner"), codeowners: "* @alice", changedPaths: ["a"] } },
    );
    expect(owner.quorum[0]?.eligible).toEqual([user("owner")]);
  });

  it("does not fall back for a static list", () => {
    const error = openError({ approvers: { static: ["user:alice"] } });
    expect(error.code).toBe("approval_unsatisfiable");
  });

  it("names why a policy nobody can satisfy fails", () => {
    const error = openError(
      { approvers: { resolver: "codeowners", fallback: "user:alice" } },
      { resolverInputs: { owner: user("alice"), codeowners: "* @Alice", changedPaths: ["x"] } },
    );
    expect(error.code).toBe("approval_unsatisfiable");
    expect(error.message).toContain("group approvers needs 1 approver but 0 are eligible");
    expect(error.message).toContain(
      "codeowners resolver found user:Alice (excluded as requester and run_initiator)",
    );
    expect(error.message).toContain("fallback user:alice found user:alice (excluded as");
    expect(error.message).toContain("the factory owner found user:alice (excluded as");
  });

  it("refuses a count larger than the eligible set", () => {
    const error = openError({ count: 3 });
    expect(error.message).toContain("needs 3 approvers but 2 are eligible");
  });

  it("refuses groups that need more distinct people than exist across them", () => {
    const error = openError({
      quorum: [
        { name: "first", approvers: { static: ["user:bob", "user:carol"] }, count: 1 },
        { name: "second", approvers: { static: ["user:bob"] }, count: 1 },
        { name: "third", approvers: { static: ["user:carol"] }, count: 1 },
      ],
    });
    expect(error.code).toBe("approval_unsatisfiable");
    expect(error.message).toContain("need 3 distinct approvers but at most 2");
  });

  it("refuses malformed policies", () => {
    const neither = policies.open({ ...input(), policy: { binds_to: "change" } });
    expect(neither.ok ? null : neither.error.code).toBe("invalid_policy");
    expect(
      openError({
        quorum: [
          { name: "a", approvers: { static: ["user:bob"] }, count: 1 },
          { name: "a", approvers: { static: ["user:carol"] }, count: 1 },
        ],
      }).code,
    ).toBe("invalid_policy");
    expect(openError({ approvers: { static: ["nobody"] } }).code).toBe("invalid_policy");
    expect(openError({ timeout: { expire_after: "soon" } }).code).toBe("invalid_policy");
  });
});

describe("open: exclusions", () => {
  it("excludes all four parties by default", () => {
    const o = opened(
      { approvers: { static: ["user:alice", "user:ivan", "user:pete", "user:bob"] } },
      {
        parties: {
          requester: user("alice"),
          initiator: user("ivan"),
          agent: bot,
          lastPusher: user("pete"),
        },
      },
    );
    expect(o.quorum[0]?.eligible).toEqual([user("bob")]);
    expect(o.excluded).toEqual([user("alice"), user("ivan"), bot, user("pete")]);
    expect(o.exclude).toEqual([
      "requester",
      "run_initiator",
      "agent",
      "last_pusher",
      "contributor",
    ]);
  });

  it("excludes only the parties the policy names", () => {
    const o = opened(
      { approvers: { static: ["user:alice", "user:pete"] }, exclude: ["last_pusher"] },
      { parties: { ...parties, lastPusher: user("pete") } },
    );
    expect(o.quorum[0]?.eligible).toEqual([user("alice")]);
  });

  it("allows a solo owner to approve their own work only when the policy says so", () => {
    const solo = {
      parties: { requester: user("owner"), initiator: user("owner"), agent: bot, lastPusher: bot },
    };
    expect(
      opened({ approvers: { resolver: "codeowners" }, exclude: ["agent"] }, solo).quorum[0]
        ?.eligible,
    ).toEqual([user("owner")]);
    expect(policies.open(input({ approvers: { resolver: "codeowners" } }, solo)).ok).toBe(false);
  });
});

describe("open: CEL", () => {
  it("evaluates an approver policy with @agentrail/cel over the known candidates", () => {
    const o = opened(
      { approvers: { policy: '"security" in approver.teams || "owner" in approver.roles' } },
      {
        resolverInputs: {
          owner: user("owner"),
          teams: { security: team("sam", "alice"), web: team("will") },
        },
      },
    );
    expect(o.quorum[0]?.eligible).toEqual(team("owner", "sam"));
  });

  it("drops a quorum group whose `when` is false and keeps one it can't evaluate", () => {
    const quorum = [
      { name: "review", approvers: { static: ["user:bob"] }, count: 1 },
      {
        name: "security",
        approvers: { static: ["user:carol"] },
        count: 1,
        when: 'change.paths.exists(p, p.startsWith("auth/"))',
      },
    ];
    const ui = opened(
      { quorum },
      { resolverInputs: { owner: user("owner"), changedPaths: ["ui/a.ts"] } },
    );
    expect(ui.quorum.map((g) => g.group)).toEqual(["review"]);
    const auth = opened(
      { quorum },
      { resolverInputs: { owner: user("owner"), changedPaths: ["auth/a.ts"] } },
    );
    expect(auth.quorum.map((g) => g.group)).toEqual(["review", "security"]);
    // No changed paths: `change` is unbound, so the condition fails closed (the group stays).
    const unknown = opened({ quorum });
    expect(unknown.quorum.map((g) => g.group)).toEqual(["review", "security"]);
    expect(unknown.notes).toContain(
      "group security: when could not be evaluated, so it is required",
    );
  });

  it("refuses an expression that does not compile, and a policy where no group applies", () => {
    expect(openError({ approvers: { policy: "approver.id ==" } }).code).toBe("invalid_policy");
    const never: CelPredicate = () => ({ ok: true, value: false });
    const result = approvalPolicies({ cel: never }).open(
      input({
        quorum: [{ name: "a", approvers: { static: ["user:bob"] }, count: 1, when: "false" }],
      }),
    );
    expect(result.ok ? null : result.error.code).toBe("no_required_group");
  });

  it("takes an injected evaluator", () => {
    const cel = vi.fn<CelPredicate>((_, bindings) => ({
      ok: true,
      value: (bindings.approver as { id: string }).id === "owner",
    }));
    const result = approvalPolicies({ cel }).open(input({ approvers: { policy: "custom" } }));
    expect(result.ok && result.value.quorum[0]?.eligible).toEqual([user("owner")]);
    expect(cel).toHaveBeenCalledWith("custom", expect.objectContaining({ run: { id: "run_1" } }));
  });
});

describe("open: timers", () => {
  const H = 3_600_000;

  it("sets expiry and the reminder, escalation and expiry timers in due order", () => {
    const o = opened({
      timeout: { remind_every: "4h", escalate_after: "10h", expire_after: "1d" },
    });
    expect(o.expiresAt).toBe(NOW + 24 * H);
    expect(o.timers).toEqual([
      { purpose: "approval_reminder", due: NOW + 4 * H },
      { purpose: "approval_reminder", due: NOW + 8 * H },
      { purpose: "approval_escalation", due: NOW + 10 * H },
      { purpose: "approval_reminder", due: NOW + 12 * H },
      { purpose: "approval_reminder", due: NOW + 16 * H },
      { purpose: "approval_reminder", due: NOW + 20 * H },
      { purpose: "approval_expiry", due: NOW + 24 * H },
    ]);
  });

  it("lists only the first reminder without an expiry, and none past expiry", () => {
    expect(opened({ timeout: { remind_every: "30m" } }).timers).toEqual([
      { purpose: "approval_reminder", due: NOW + H / 2 },
    ]);
    const late = opened({ timeout: { escalate_after: "2d", expire_after: "1d" } });
    expect(late.timers).toEqual([{ purpose: "approval_expiry", due: NOW + 24 * H }]);
    expect(opened().timers).toEqual([]);
    expect(opened().expiresAt).toBeUndefined();
    const many = opened({ timeout: { remind_every: "1s", expire_after: "1w" } });
    expect(many.timers.filter((t) => t.purpose === "approval_reminder")).toHaveLength(
      MAX_REMINDERS,
    );
  });
});

describe("open: auto-approve", () => {
  const scope = { tiers: ["low" as const], classes: ["docs"] };

  it("auto-approves only in auto mode for work inside the autonomy scope", () => {
    const at = (mode: "approve" | "shadow" | "auto", risk: "low" | "high", cls = "docs") =>
      opened(
        {},
        {
          authority: {
            scopeKey: "sha256:" + "1".repeat(64),
            epoch: 0,
            transitionId: "test",
            transitionSeq: 1,
            teamSwitchGen: 0,
            globalSwitchGen: 0,
            policyDigest: "sha256:" + "2".repeat(64),
            mode,
            shadowPrediction: { wouldAutoApprove: true, vetoes: [] },
          },
          autonomy: { mode, scope, work: { risk, class: cls } },
        },
      );
    expect(at("auto", "low").autoApprove).toBe(true);
    expect(at("auto", "high").autoApprove).toBeUndefined();
    expect(at("auto", "low", "feature").autoApprove).toBeUndefined();
    expect(at("approve", "low").autoApprove).toBeUndefined();
    expect(at("shadow", "low").autoApprove).toBeUndefined();
    expect(at("shadow", "low").wouldAutoApprove).toBe(true);
    expect(at("shadow", "high").wouldAutoApprove).toBe(false);
    expect(opened({}, { autonomy: { mode: "auto" } }).autoApprove).toBeUndefined();
    expect(opened().autoApprove).toBeUndefined();
  });
});

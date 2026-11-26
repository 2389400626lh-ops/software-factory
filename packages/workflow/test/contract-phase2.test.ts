import type { Principal, PrincipalRef, Role, User } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import { describe, expect, it } from "vitest";
import type {
  AgentStageRequest,
  AttemptAssignment,
  BudgetAdmission,
  BudgetAdmissionInput,
  DirectoryView,
  LeaseGrant,
  WorkerHello,
  WorkerRefusal,
  WorkerService,
} from "../src/index.ts";

/**
 * The Phase 2 additions to contract.ts (P2-00) have no behaviour of their own. These tests show
 * that each can be implemented as written and that its values survive JSON, as they must to cross
 * a process boundary. P2-02, P2-03 and P2-08 build the real ones.
 */
const roundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("WorkerService", () => {
  const fence: Fence = { stream: "run:r_1", holder: "alice-mbp", epoch: 1, generation: 2 };
  const lease: LeaseGrant = {
    leaseId: "r_1:implement:1:lease1",
    fence,
    expiresAt: 1_000_060_000,
    ttlMs: 60_000,
    heartbeatMs: 20_000,
  };

  /** One lease, one report: the at-most-once rule the contract states. */
  function fake(): WorkerService & { reports: number } {
    let reported: string | undefined;
    const stale = (f: Fence) =>
      f.holder !== fence.holder || f.epoch !== fence.epoch || f.generation !== fence.generation;
    const refuse = (code: WorkerRefusal["code"]) =>
      ({ ok: false, error: { code, message: code } }) as const;
    return {
      reports: 0,
      async hello(_worker, hello) {
        if (hello.epochSeen > 2) return refuse("stale_epoch");
        return {
          ok: true,
          value: {
            coordinator: "mini",
            epoch: 2,
            pools: hello.pools.filter((p) => p === "laptop"),
            leaseTtlMs: 60_000,
            heartbeatMs: 20_000,
            serverTime: 1_000_000_000,
          },
        };
      },
      async claim(worker, claim) {
        if (worker !== fence.holder || claim.free < 1) return { ok: true, value: null };
        const assignment: AttemptAssignment = {
          lease,
          request: { runId: "r_1" } as AgentStageRequest,
          access: { model: { token: "test-token-sfrun", expiresAt: lease.expiresAt } },
        };
        return { ok: true, value: assignment };
      },
      async renew(worker, f) {
        if (stale(f) || worker !== f.holder) return refuse("stale_fence");
        return { ok: true, value: { expiresAt: lease.expiresAt + 20_000, ttlMs: 60_000 } };
      },
      async report(worker, f, report) {
        if (stale(f) || worker !== f.holder) return refuse("stale_fence");
        const body = JSON.stringify(report);
        if (reported !== undefined && reported !== body) return refuse("invalid_report");
        if (reported === undefined) this.reports += 1;
        reported = body;
        return { ok: true, value: undefined };
      },
      async release(worker, f) {
        return stale(f) || worker !== f.holder
          ? refuse("stale_fence")
          : { ok: true, value: undefined };
      },
    };
  }

  it("can be implemented, and lands a retried report once", async () => {
    const service = fake();
    const hello: WorkerHello = {
      protocol: 1,
      version: "0.2.0",
      pools: ["laptop", "gpu"],
      tags: [],
      providers: ["docker"],
      harnesses: ["claude-code"],
      capacity: { agents: 2 },
      epochSeen: 2,
    };
    const welcome = await service.hello("alice-mbp", roundTrip(hello));
    expect(welcome.ok && welcome.value.pools).toEqual(["laptop"]);
    const claimed = await service.claim(
      "alice-mbp",
      { free: 1, waitMs: 0 },
      new AbortController().signal,
    );
    if (!claimed.ok || !claimed.value) throw new Error("no assignment");
    const held = roundTrip(claimed.value).lease.fence;
    const report = {
      outcome: { kind: "no_op", reason: "nothing to do", usage: { costUsd: 0 } },
    } as const;
    expect((await service.report("alice-mbp", held, report)).ok).toBe(true);
    expect((await service.report("alice-mbp", held, roundTrip(report))).ok).toBe(true);
    expect(service.reports).toBe(1);
    const other = { ...report, outcome: { ...report.outcome, reason: "something else" } };
    expect(await service.report("alice-mbp", held, other)).toMatchObject({
      ok: false,
      error: { code: "invalid_report" },
    });
  });

  it("refuses a fence from before a promotion", async () => {
    const service = fake();
    const old: Fence = { ...fence, generation: 1 };
    expect(await service.renew("alice-mbp", old)).toMatchObject({ error: { code: "stale_fence" } });
    expect(await service.renew("bob-mbp", fence)).toMatchObject({ error: { code: "stale_fence" } });
  });
});

describe("DirectoryView", () => {
  const IMPLIED: Record<Role, Role[]> = {
    admin: ["admin", "maintainer", "approver", "requester", "viewer"],
    maintainer: ["maintainer", "approver", "requester", "viewer"],
    approver: ["approver", "viewer"],
    requester: ["requester", "viewer"],
    viewer: ["viewer"],
  };

  /** A tiny team directory: enough to show the contract's id rules are implementable. */
  function team(users: User[]): DirectoryView {
    const byId = new Map(users.map((u) => [u.id, u]));
    const bound = (key: string) =>
      users.find((u) => u.identities.some((i) => JSON.stringify(i).toLowerCase() === key));
    const view: DirectoryView = {
      mode: "team",
      resolve(identity) {
        const owner = bound(JSON.stringify(identity).toLowerCase());
        if (owner) return { kind: "user", id: owner.id };
        if (identity.kind === "github") return { kind: "user", id: identity.login.toLowerCase() };
        const rest =
          identity.kind === "tailnet"
            ? identity.login
            : identity.kind === "slack"
              ? `${identity.team}/${identity.user}`
              : `${identity.organization}/${identity.user}`;
        return { kind: "user", id: `${identity.kind}/${rest}` };
      },
      canonical: (p) => p,
      user: (id) => byId.get(id),
      roles(p) {
        const u = p.kind === "user" ? byId.get(p.id) : undefined;
        if (u?.status !== "active") return [];
        return [...new Set(u.roles.flatMap((r) => IMPLIED[r]))];
      },
      expand(ref: PrincipalRef) {
        const [kind, id] = ref.split(":") as [string, string];
        if (kind === "user") return byId.has(id) ? [{ kind: "user", id }] : undefined;
        if (kind === "role")
          return users
            .filter((u) => view.roles({ kind: "user", id: u.id }).includes(id as Role))
            .map((u): Principal => ({ kind: "user", id: u.id }));
        return undefined;
      },
      can(p, action, run) {
        const roles = view.roles(p);
        if (action === "read") return roles.includes("viewer");
        if (action === "runs.act_own")
          return roles.includes("requester") && run?.requester.id === p.id;
        if (action === "approvals.decide") return roles.includes("approver");
        return roles.includes("admin");
      },
      owners: () => [],
    };
    return view;
  }

  const users: User[] = [
    {
      id: "alice",
      roles: ["admin"],
      identities: [
        { kind: "github", login: "Alice" },
        { kind: "slack", team: "T0ACME42", user: "U0ALICE1" },
      ],
      status: "active",
    },
    { id: "priya.nair", roles: ["requester"], identities: [], status: "active" },
    { id: "carol", roles: ["approver"], identities: [], status: "deactivated" },
  ];
  const dir = team(users);

  it("resolves every channel of one person to one principal", () => {
    expect(dir.resolve({ kind: "github", login: "ALICE" })).toEqual({ kind: "user", id: "alice" });
    expect(dir.resolve({ kind: "slack", team: "T0ACME42", user: "U0ALICE1" })).toEqual({
      kind: "user",
      id: "alice",
    });
  });

  it("keeps unbound identities apart from every directory id and GitHub login", () => {
    const slack = dir.resolve({ kind: "slack", team: "T0ACME42", user: "U0BOB" });
    expect(slack.id).toBe("slack/T0ACME42/U0BOB");
    expect(slack.id).toMatch(/\//);
    expect(dir.resolve({ kind: "github", login: "mallory" })).toEqual({
      kind: "user",
      id: "mallory",
    });
  });

  it("expands role references with implications, skipping deactivated users", () => {
    expect(dir.expand("role:approver")?.map((p) => p.id)).toEqual(["alice"]);
    expect(dir.can({ kind: "user", id: "carol" }, "approvals.decide")).toBe(false);
    const priya: Principal = { kind: "user", id: "priya.nair" };
    expect(dir.can(priya, "runs.act_own", { requester: priya })).toBe(true);
    expect(dir.can(priya, "runs.act_own", { requester: { kind: "user", id: "alice" } })).toBe(
      false,
    );
  });
});

describe("BudgetPolicy.admit", () => {
  it("can be implemented over the input it is given", () => {
    const admit = (input: BudgetAdmissionInput): BudgetAdmission => {
      const day = new Date(input.now).toISOString().slice(0, 10);
      const limit = input.factory?.workflows?.[input.workflow]?.daily?.max_cost_usd;
      if (limit === undefined) return { ok: true };
      const spent = input.spend
        .filter(
          (s) => s.workflow === input.workflow && new Date(s.at).toISOString().startsWith(day),
        )
        .reduce((sum, s) => sum + s.usd, 0);
      return spent + (input.expectedUsd ?? 0) > limit
        ? {
            ok: false,
            scope: { kind: "workflow", name: input.workflow },
            window: "daily",
            limitUsd: limit,
            spentUsd: spent,
          }
        : { ok: true };
    };
    const now = Date.parse("2026-11-25T12:00:00Z");
    const input: BudgetAdmissionInput = {
      workflow: "dev.issue-to-pr",
      factory: { workflows: { "dev.issue-to-pr": { daily: { max_cost_usd: 10 } } } },
      groups: [],
      spend: [{ runId: "r_1", workflow: "dev.issue-to-pr", usd: 8, at: now - 3_600_000 }],
      expectedUsd: 3,
      now,
    };
    expect(admit(input)).toMatchObject({ ok: false, window: "daily", limitUsd: 10, spentUsd: 8 });
    expect(admit({ ...input, expectedUsd: 1 })).toEqual({ ok: true });
  });
});

import type { Identity, Principal, PrincipalRef, Role, User } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import { identityPrincipal as directoryPrincipal } from "@agentrail/directory";
import { describe, expect, it } from "vitest";
import type {
  AgentStageRequest,
  AttemptAssignment,
  AttemptReport,
  BudgetAdmission,
  BudgetAdmissionInput,
  BudgetReservation,
  DirectoryView,
  EffectAmbiguityMs,
  EffectAttempt,
  LeaseGrant,
  LeaseId,
  PushEvidence,
  ReportAccepted,
  Result,
  SpendDelta,
  WorkerHello,
  WorkerRefusal,
  WorkerService,
} from "../src/index.ts";

/**
 * The Phase 2 additions to contract.ts (P2-00, revised in P2-00b and P2-00c) have no behaviour of their own.
 * These tests show that each can be implemented as written, with complete fixtures (no casts),
 * and that every value survives the JSON wire, success bodies included. P2-02, P2-03 and P2-08
 * build the real ones; the fakes here hold the rules those tasks must keep.
 */
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// Phase 2 has one coordinator, so the coordinator epoch (core's generation) is always 1.
const fence = {
  stream: "run:r_1",
  holder: "alice-mbp",
  epoch: 1,
  generation: 1,
} satisfies Fence;
const leaseId = "r_1:implement:1:g1e1" satisfies LeaseId;
const lease = {
  leaseId,
  fence,
  expiresAt: 1_000_060_000,
  ttlMs: 60_000,
  remainingMs: 60_000,
  heartbeatMs: 20_000,
} satisfies LeaseGrant;

const request = {
  runId: "r_1",
  stage: { id: "implement", attempt: 1 },
  agent: {
    meta: {
      name: "implementer",
      description: "Writes the change.",
      permissions: "workspace_write",
    },
    instructions: "Fix the bug the work item describes.",
    digest: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
  },
  harness: "claude-code",
  model: "anthropic/claude-sonnet-5-5",
  permissions: "workspace_write",
  runner: { name: "default", spec: {} },
  pool: { name: "laptop", spec: { providers: [{ type: "docker", isolation: "container" }] } },
  workItem: {
    id: "wi_1",
    title: "add() subtracts instead of adding",
    body: "Calling add(2, 3) returns -1. It should return 5.",
    source: {
      type: "github.issue",
      externalId: "acme/demo#7",
      url: "https://github.com/acme/demo/issues/7",
    },
    requester: { kind: "user", id: "alice" },
    domain: "software",
    repo: "acme/demo",
    createdAt: "2026-11-25T00:00:00Z",
  },
  repo: {
    slug: "acme/demo",
    cloneUrl: "https://github.com/acme/demo.git",
    baseRef: "main",
    baseSha: "1111111111111111111111111111111111111111",
  },
  pushRef: "refs/heads/factory/r_1/implement",
  inputs: [],
  outputs: [{ name: "change", type: "git/change" }],
  limits: { maxCostUsd: 5 },
} satisfies AgentStageRequest;

const assignment = {
  claimId: "claim-1",
  lease,
  request,
  access: {
    git: {
      id: "s_1",
      remoteUrl: "http://127.0.0.1:7461/s_1/test-secret-0000",
      expiresAt: 1_000_000_000 + 6 * 3_600_000,
    },
    model: { token: "test-token-sfrun", expiresAt: 1_000_000_000 + 6 * 3_600_000 },
  },
} satisfies AttemptAssignment;

const noOp = {
  outcome: { kind: "no_op", reason: "nothing to do", usage: { costUsd: 0 } },
} satisfies AttemptReport;

describe("WorkerService", () => {
  /**
   * One lease, one report, over a fake clock. It keeps the contract's rules: the full fence is
   * checked (stream too), release ends the lease, a recorded report's receipt holds the digest of
   * the worker's request and is read before the fence, and a claim retried with its id gets the
   * same assignment only from the same worker, only while the lease is live, with the time left.
   */
  function fake(clock: { now: number }) {
    let live = true;
    let receipt: { request: string; answer: ReportAccepted } | undefined;
    const claims = new Map<string, AttemptAssignment>();
    let reports = 0;
    const granted = clock.now;
    /** The receipt's `request` digest stands in as the canonical JSON it is taken over. */
    const requestOf = (worker: string, f: Fence, report: AttemptReport) =>
      JSON.stringify({ fence: f, report, worker });
    const same = (f: Fence) =>
      f.stream === fence.stream &&
      f.holder === fence.holder &&
      f.epoch === fence.epoch &&
      f.generation === fence.generation;
    const current = (f: Fence) => live && same(f) && clock.now < lease.expiresAt;
    const refuse = (code: WorkerRefusal["code"], reason?: WorkerRefusal["reason"]) =>
      ({ ok: false, error: { code, message: code, ...(reason ? { reason } : {}) } }) as const;
    const service: WorkerService = {
      async hello(_worker, hello) {
        return {
          ok: true,
          value: {
            coordinator: "mini",
            epoch: 1,
            pools: hello.pools.filter((p) => p === "laptop"),
            tags: ["macos"],
            leaseTtlMs: 60_000,
            heartbeatMs: 20_000,
            serverTime: clock.now,
          },
        };
      },
      async claim(worker, claim) {
        // Kept by the authenticated worker and the claim id, never by the claim id alone.
        const earlier = claims.get(`${worker}|${claim.claimId}`);
        if (earlier) {
          // The live fence first: an ended lease's credentials are never handed out again.
          if (!current(earlier.lease.fence)) return refuse("stale_fence", "expired");
          const remainingMs = lease.expiresAt - clock.now;
          return { ok: true, value: { ...earlier, lease: { ...earlier.lease, remainingMs } } };
        }
        if (worker !== fence.holder || claim.free < 1 || claims.size > 0)
          return { ok: true, value: null };
        const given = { ...assignment, claimId: claim.claimId };
        claims.set(`${worker}|${claim.claimId}`, given);
        return { ok: true, value: given };
      },
      async renew(worker, f) {
        if (worker !== f.holder || !current(f)) return refuse("stale_fence", "expired");
        return { ok: true, value: { leaseId, expiresAt: clock.now + 60_000, ttlMs: 60_000 } };
      },
      async pushes(worker, f) {
        if (worker !== f.holder || !current(f)) return refuse("stale_fence", "expired");
        const evidence = {
          leaseId,
          sessionId: "s_1",
          pushes: [
            {
              ref: request.pushRef,
              oldSha: request.repo.baseSha,
              newSha: "2222222222222222222222222222222222222222",
              at: granted + 1_000,
              accepted: true,
            },
          ],
          frozen: false,
        } satisfies PushEvidence;
        return { ok: true, value: evidence };
      },
      async report(worker, f, report) {
        const sent = requestOf(worker, f, report);
        // The receipt first: an identical retry gets the first answer, whatever the lease's state.
        if (receipt && worker === f.holder && same(f)) {
          if (receipt.request !== sent) return refuse("invalid_report");
          return { ok: true, value: { ...receipt.answer, duplicate: true } };
        }
        if (worker !== f.holder || !current(f)) return refuse("stale_fence", "expired");
        reports += 1;
        receipt = { request: sent, answer: { leaseId, duplicate: false } };
        return { ok: true, value: receipt.answer };
      },
      async release(worker, f) {
        if (worker !== f.holder || !current(f)) return refuse("stale_fence", "released");
        live = false;
        return { ok: true, value: { leaseId } };
      },
    };
    return { service, reports: () => reports };
  }

  const hello = {
    protocol: 1,
    version: "0.2.0",
    pools: ["laptop", "gpu"],
    providers: ["docker"],
    harnesses: ["claude-code"],
    capacity: { agents: 2 },
  } satisfies WorkerHello;

  it("carries every success and refusal as JSON with an explicit value", async () => {
    const clock = { now: 1_000_000_000 };
    const { service } = fake(clock);
    const welcome = wire(await service.hello("alice-mbp", wire(hello)));
    expect(welcome).toEqual({
      ok: true,
      value: expect.objectContaining({ pools: ["laptop"], tags: ["macos"] }),
    });
    const claimed = wire(
      await service.claim(
        "alice-mbp",
        { claimId: "claim-1", free: 1, waitMs: 0 },
        new AbortController().signal,
      ),
    );
    if (!claimed.ok || !claimed.value) throw new Error("no assignment");
    expect(claimed.value).toEqual(assignment);
    const accepted = wire(await service.report("alice-mbp", claimed.value.lease.fence, noOp));
    expect(accepted).toEqual({ ok: true, value: { leaseId, duplicate: false } });
    expect(Object.hasOwn(accepted, "value")).toBe(true);
    const refused = wire(await service.renew("bob-mbp", fence));
    expect(refused).toEqual({
      ok: false,
      error: { code: "stale_fence", message: "stale_fence", reason: "expired" },
    });
  });

  it("gives a lost report reply's retry its first answer, after the lease has expired", async () => {
    const clock = { now: 1_000_000_000 };
    const { service, reports } = fake(clock);
    await service.report("alice-mbp", fence, noOp); // recorded; the reply is lost
    clock.now = lease.expiresAt + 1;
    const retried: Result<ReportAccepted, WorkerRefusal> = wire(
      await service.report("alice-mbp", wire(fence), wire(noOp)),
    );
    expect(retried).toEqual({ ok: true, value: { leaseId, duplicate: true } });
    expect(reports()).toBe(1);
    const other = {
      outcome: { ...noOp.outcome, reason: "something else" },
    } satisfies AttemptReport;
    expect(await service.report("alice-mbp", fence, other)).toMatchObject({
      ok: false,
      error: { code: "invalid_report" },
    });
  });

  it("ends the lease on release: a new report after it is refused", async () => {
    const clock = { now: 1_000_000_000 };
    const { service, reports } = fake(clock);
    expect(await service.release("alice-mbp", fence, "shutdown")).toEqual({
      ok: true,
      value: { leaseId },
    });
    expect(await service.renew("alice-mbp", fence)).toMatchObject({
      error: { code: "stale_fence" },
    });
    expect(await service.report("alice-mbp", fence, noOp)).toMatchObject({
      error: { code: "stale_fence" },
    });
    expect(reports()).toBe(0);
  });

  it("checks the whole fence: another stream, holder or generation is stale", async () => {
    const { service } = fake({ now: 1_000_000_000 });
    for (const other of [
      { ...fence, stream: "run:r_2" },
      { ...fence, generation: 2 },
      { ...fence, epoch: 2 },
    ] satisfies Fence[])
      expect(await service.renew("alice-mbp", other)).toMatchObject({
        error: { code: "stale_fence" },
      });
    expect(await service.renew("bob-mbp", fence)).toMatchObject({ error: { code: "stale_fence" } });
  });

  it("answers a claim retried with its id, from the same worker, with the time left", async () => {
    const clock = { now: 1_000_000_000 };
    const { service } = fake(clock);
    const signal = new AbortController().signal;
    const claim = { claimId: "claim-7", free: 1, waitMs: 0 };
    const first = await service.claim("alice-mbp", claim, signal);
    clock.now += 15_000;
    const again = wire(await service.claim("alice-mbp", wire(claim), signal));
    if (!first.ok || !first.value || !again.ok || !again.value) throw new Error("no assignment");
    expect(again.value.lease.leaseId).toBe(first.value.lease.leaseId);
    expect(again.value.lease.remainingMs).toBe(45_000);
    // Another worker's claim with the same id never gets the first worker's credentials.
    expect(await service.claim("bob-mbp", claim, signal)).toEqual({ ok: true, value: null });
    expect(await service.claim("alice-mbp", { ...claim, claimId: "claim-8" }, signal)).toEqual({
      ok: true,
      value: null,
    });
    // Once the lease has ended, the retry is refused, credentials and all.
    clock.now = lease.expiresAt + 1;
    expect(await service.claim("alice-mbp", claim, signal)).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
  });

  it("times the worker's first deadline from the first send of its claim id", () => {
    const margin = (ttlMs: number) => Math.max(2_000, ttlMs / 10);
    // The first claim was sent at 0 and its reply lost; the retry went at 15 s.
    const firstSend = 0;
    const retrySend = 15_000;
    const deadline = (g: LeaseGrant) =>
      Math.min(firstSend + g.ttlMs, retrySend + g.remainingMs) - margin(g.ttlMs);
    // The coordinator granted at 1 s and answered the retry with 44 s left.
    expect(deadline({ ...lease, remainingMs: 44_000 })).toBe(53_000);
    // Never later than the coordinator's own expiry, at 61 s.
    expect(deadline({ ...lease, remainingMs: 44_000 })).toBeLessThan(61_000);
  });

  it("reads a live lease's own push records, and no one else's", async () => {
    const { service } = fake({ now: 1_000_000_000 });
    const evidence = wire(await service.pushes("alice-mbp", fence));
    expect(evidence).toMatchObject({ ok: true, value: { leaseId, sessionId: "s_1" } });
    expect(await service.pushes("bob-mbp", fence)).toMatchObject({
      error: { code: "stale_fence" },
    });
  });

  it("names the full fence in the lease id", () => {
    const format = (runId: string, stage: { id: string; attempt: number }, f: Fence): LeaseId =>
      `${runId}:${stage.id}:${stage.attempt}:g${f.generation}e${f.epoch}`;
    expect(format("r_1", request.stage, fence)).toBe(leaseId);
    // A reclaim raises the lease epoch, so the next lease of the attempt has another id.
    expect(format("r_1", request.stage, { ...fence, epoch: 2 })).not.toBe(leaseId);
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

  type Binding = { user: string; identity: Identity; bound: boolean };

  const identityPrincipal = (identity: Identity): Principal => {
    if (identity.kind === "github") return { kind: "user", id: identity.login.toLowerCase() };
    if (identity.kind !== "linear" && identity.kind !== "slack" && identity.kind !== "tailnet")
      return directoryPrincipal(identity);
    const rest =
      identity.kind === "tailnet"
        ? identity.login
        : identity.kind === "slack"
          ? `${identity.team}/${identity.user}`
          : `${identity.organization}/${identity.user}`;
    return { kind: "user", id: `${identity.kind}/${rest}` };
  };
  const key = (p: Principal) => `${p.kind}:${p.id.toLowerCase()}`;

  /** A team directory over a binding history: enough to hold the contract's identity rules. */
  function team(users: User[], history: Binding[]): DirectoryView {
    const byId = new Map(users.map((u) => [u.id, u]));
    const matches = (a: Identity, b: Identity) =>
      a.kind === "github" && b.kind === "github"
        ? a.id !== undefined && b.id !== undefined
          ? a.id === b.id
          : a.login.toLowerCase() === b.login.toLowerCase()
        : JSON.stringify(a) === JSON.stringify(b);
    const view: DirectoryView = {
      mode: "team",
      resolve(identity) {
        let owner: string | undefined;
        for (const b of history)
          if (matches(b.identity, identity)) owner = b.bound ? b.user : undefined;
        return owner ? { kind: "user", id: owner } : identityPrincipal(identity);
      },
      aliases(p) {
        const found = new Map<string, Principal>([[key(p), p]]);
        for (const b of history) {
          const ip = identityPrincipal(b.identity);
          if (key(ip) === key(p)) found.set(`user:${b.user}`, { kind: "user", id: b.user });
          if (p.kind === "user" && p.id === b.user) found.set(key(ip), ip);
        }
        return [...found.values()];
      },
      samePerson(a, b) {
        const left = new Set(view.aliases(a).map(key));
        return view.aliases(b).some((p) => left.has(key(p)));
      },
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
        // Exactly the requester recorded on the run: never through an alias.
        if (action === "runs.act_own")
          return roles.includes("requester") && !!run && key(run.requester) === key(p);
        if (action === "approvals.decide") return roles.includes("approver");
        return roles.includes("admin");
      },
      authenticatedPrincipal: (proof) =>
        proof.kind === "owner_socket" || proof.kind === "owner_session"
          ? { kind: "user", id: "alice.chen" }
          : view.resolve(proof),
      canActAs(proof, actor, action, run) {
        const now = view.authenticatedPrincipal?.(proof);
        return !!now && key(now) === key(actor) && view.can(actor, action, run);
      },
      owners: () => [],
    };
    return view;
  }

  const users = [
    {
      id: "alice.chen",
      roles: ["admin"],
      identities: [
        { kind: "github", login: "Alice", id: 1012345 },
        { kind: "slack", team: "T0ACME42", user: "U0ALICE1" },
      ],
      status: "active",
    },
    { id: "priya.nair", roles: ["requester", "approver"], identities: [], status: "active" },
    { id: "dev.ops", roles: ["approver"], identities: [], status: "active" },
    { id: "carol_d", roles: ["approver"], identities: [], status: "deactivated" },
  ] satisfies User[];
  const github = { kind: "github", login: "Alice", id: 1012345 } satisfies Identity;
  const slack = { kind: "slack", team: "T0ACME42", user: "U0ALICE1" } satisfies Identity;
  const borrowed = { kind: "slack", team: "T0ACME42", user: "U0SHARED" } satisfies Identity;
  const history: Binding[] = [
    { user: "alice.chen", identity: github, bound: true },
    { user: "alice.chen", identity: slack, bound: true },
    // A Slack identity bound to Priya, then moved to the ops user.
    { user: "priya.nair", identity: borrowed, bound: true },
    { user: "priya.nair", identity: borrowed, bound: false },
    { user: "dev.ops", identity: borrowed, bound: true },
  ];
  const dir = team(users, history);

  it("resolves every channel of one person to one principal, by GitHub id over login", () => {
    expect(dir.resolve({ kind: "github", login: "ALICE", id: 1012345 })).toEqual({
      kind: "user",
      id: "alice.chen",
    });
    expect(dir.resolve(slack)).toEqual({ kind: "user", id: "alice.chen" });
    // Someone who took the login after a rename: another numeric id, so not Alice.
    expect(dir.resolve({ kind: "github", login: "alice", id: 9999999 })).toEqual({
      kind: "user",
      id: "alice",
    });
  });

  it("never lets an unbound identity inherit a role", () => {
    const outsider = dir.resolve({ kind: "github", login: "mallory" });
    expect(outsider).toEqual({ kind: "user", id: "mallory" });
    expect(dir.roles(outsider)).toEqual([]);
    // Directory ids always contain '.' or '_', so no GitHub login can name one.
    for (const u of users) expect(u.id).toMatch(/[._]/);
    expect(dir.roles(dir.resolve({ kind: "github", login: "alice", id: 9999999 }))).toEqual([]);
    const slackOutsider = dir.resolve({ kind: "slack", team: "T0ACME42", user: "U0BOB" });
    expect(slackOutsider.id).toBe("slack/T0ACME42/U0BOB");
    expect(dir.roles(slackOutsider)).toEqual([]);
  });

  it("only adds exclusions when an identity is rebound", () => {
    const requester = { kind: "user", id: "slack/T0ACME42/U0SHARED" } satisfies Principal;
    // Recorded unbound, then bound to Priya, then moved: both stay possible requesters.
    expect(dir.samePerson(requester, { kind: "user", id: "priya.nair" })).toBe(true);
    expect(dir.samePerson(requester, { kind: "user", id: "dev.ops" })).toBe(true);
    expect(dir.samePerson(requester, { kind: "user", id: "alice.chen" })).toBe(false);
    expect(dir.resolve(borrowed)).toEqual({ kind: "user", id: "dev.ops" });
    // A Phase 1 principal (a GitHub login) is the same person as the user it was bound to.
    expect(dir.samePerson({ kind: "user", id: "alice" }, { kind: "user", id: "alice.chen" })).toBe(
      true,
    );
  });

  it("grants a moved identity's new owner nothing on the old owner's runs", () => {
    const priya = { kind: "user", id: "priya.nair" } satisfies Principal;
    const dev = { kind: "user", id: "dev.ops" } satisfies Principal;
    // A run Priya requested while the Slack identity was hers records her, immutably.
    const run = { requester: priya };
    // Their aliases meet forever, so each is excluded from approving the other's work…
    expect(dir.samePerson(priya, dev)).toBe(true);
    // …but owning a run is an exact comparison, so Dev may not act on Priya's run as its owner.
    expect(dir.can(dev, "runs.act_own", run)).toBe(false);
    expect(dir.can(priya, "runs.act_own", run)).toBe(true);
    // Authenticated as the Slack identity now: it names Dev, so it can't act as Priya.
    expect(dir.canActAs?.(borrowed, priya, "runs.act_own", run)).toBe(false);
    expect(dir.canActAs?.(slack, { kind: "user", id: "alice.chen" }, "read")).toBe(true);
    expect(dir.authenticatedPrincipal?.({ kind: "owner_socket" })).toEqual({
      kind: "user",
      id: "alice.chen",
    });
  });

  it("expands role references with implications, skipping deactivated users", () => {
    expect(dir.expand("role:approver")?.map((p) => p.id)).toEqual([
      "alice.chen",
      "priya.nair",
      "dev.ops",
    ]);
    expect(dir.can({ kind: "user", id: "carol_d" }, "approvals.decide")).toBe(false);
    const priya = { kind: "user", id: "priya.nair" } satisfies Principal;
    expect(dir.can(priya, "runs.act_own", { requester: priya })).toBe(true);
    expect(dir.can(priya, "runs.act_own", { requester: { kind: "user", id: "alice.chen" } })).toBe(
      false,
    );
  });
});

describe("BudgetPolicy.admit", () => {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  /** The workflow's daily window only: enough to show deltas and reservations compose. */
  const admit = (input: BudgetAdmissionInput): BudgetAdmission => {
    const limit = input.factory?.workflows?.[input.workflow]?.daily?.max_cost_usd;
    const usd = input.expectedUsd ?? 0;
    if (limit === undefined) return { ok: true, reservation: { usd, scopes: [] } };
    const spentUsd = input.spend
      .filter((s) => s.workflow === input.workflow && day(s.at) === day(input.now))
      .reduce((sum, s) => sum + s.usd, 0);
    const reservedUsd = input.reservations
      .filter((r) => r.workflow === input.workflow)
      .reduce((sum, r) => sum + Math.max(r.usd - r.spentUsd, 0), 0);
    const scope = { kind: "workflow", name: input.workflow } as const;
    return spentUsd + reservedUsd + usd > limit
      ? { ok: false, scope, window: "daily", limitUsd: limit, spentUsd, reservedUsd }
      : { ok: true, reservation: { usd, scopes: [scope] } };
  };
  const now = Date.parse("2026-11-25T00:30:00Z");
  const delta = (id: string, usd: number, at: number) =>
    ({
      id,
      runId: "r_1",
      workflow: "dev.issue-to-pr",
      groups: ["platform"],
      usd,
      at,
    }) satisfies SpendDelta;
  const base = {
    workflow: "dev.issue-to-pr",
    repo: "acme/infra",
    factory: { workflows: { "dev.issue-to-pr": { daily: { max_cost_usd: 10 } } } },
    groups: [],
    // A run that crossed midnight: what it spent before midnight belongs to yesterday.
    spend: [delta("mini:40", 6, now - 3_600_000), delta("mini:41", 5, now - 600_000)],
    reservations: [],
    expectedUsd: 3,
    now,
  } satisfies BudgetAdmissionInput;

  it("sums deltas per day, so a run across midnight counts in each day what it spent in it", () => {
    expect(admit(base)).toEqual({
      ok: true,
      reservation: { usd: 3, scopes: [{ kind: "workflow", name: "dev.issue-to-pr" }] },
    });
  });

  it("refuses the second of two starts that would share one remaining limit", () => {
    const first = admit(base);
    if (!first.ok) throw new Error("the first start should pass");
    const held = {
      runId: "r_2",
      workflow: "dev.issue-to-pr",
      groups: ["platform"],
      usd: first.reservation.usd,
      spentUsd: 0,
      at: now,
    } satisfies BudgetReservation;
    expect(admit({ ...base, reservations: [held] })).toEqual({
      ok: false,
      scope: { kind: "workflow", name: "dev.issue-to-pr" },
      window: "daily",
      limitUsd: 10,
      spentUsd: 5,
      reservedUsd: 3,
    });
    // Once the first run has spent its estimate, it holds nothing more than its deltas.
    const spent = { ...held, spentUsd: 3 };
    expect(admit({ ...base, reservations: [spent] }).ok).toBe(true);
  });
});

describe("effect guarantees", () => {
  /**
   * When a redelivered `lookup` effect may look, on the delivering process's own monotonic clock.
   * `startedMono` is when this process started; `ownStarts` maps its own attempts to when they
   * started. Another process's wall time (`attempt.at`) is never read.
   */
  const lookAt = (
    previous: EffectAttempt,
    me: { incarnation: string; startedMono: number; ownStarts: Map<number, number> },
    wait: EffectAmbiguityMs,
  ) =>
    (previous.incarnation === me.incarnation
      ? (me.ownStarts.get(previous.n) ?? me.startedMono)
      : me.startedMono) + wait;

  it("times the ambiguity wait on its own clock, whatever the earlier attempt's wall clock said", () => {
    const wait: EffectAmbiguityMs = 120_000;
    const me = { incarnation: "i_b", startedMono: 5_000, ownStarts: new Map([[3, 40_000]]) };
    // An attempt by the process before the restart, whose wall clock ran four minutes ahead.
    const before = wire({ n: 2, incarnation: "i_a", at: Date.now() + 240_000 }) as EffectAttempt;
    expect(lookAt(before, me, wait)).toBe(125_000);
    // This process's own attempt 3 timed out: the wait runs from when it started.
    expect(lookAt({ n: 3, incarnation: "i_b", at: 0 }, me, wait)).toBe(160_000);
  });

  it("explains why a lookup effect waits before it looks", () => {
    const wait: EffectAmbiguityMs = 120_000;
    /** A provider that commits a POST some time after it was sent. */
    const provider = (commitDelayMs: number) => {
      const committed: { key: string; at: number }[] = [];
      return {
        post: (key: string, at: number) => committed.push({ key, at: at + commitDelayMs }),
        find: (key: string, at: number) => committed.some((c) => c.key === key && c.at <= at),
        count: () => committed.length,
      };
    };
    // The first delivery's POST lands 30 s after it was sent; the coordinator crashed meanwhile.
    for (const [lookAt, duplicates] of [
      [10_000, 2], // looking at once: the marker isn't there yet, so it posts again
      [wait, 1], // waiting past the ambiguity window: the lookup finds the first post
    ] as const) {
      const github = provider(30_000);
      github.post("fx:r_1:comment", 0);
      if (!github.find("fx:r_1:comment", lookAt)) github.post("fx:r_1:comment", lookAt);
      expect(github.count()).toBe(duplicates);
    }
  });
});

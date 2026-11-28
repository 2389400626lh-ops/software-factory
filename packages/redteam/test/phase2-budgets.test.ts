/**
 * The Wave 4 red team (P2-50), budgets: who may start a run over budget (ADR-0019 §6, condition
 * 6), and two runs at once against one remaining limit (condition 3).
 *
 * Real: the workflow engine with the run domain and its budget book, `budgetPolicy()` from
 * @agentrail/budgets (the one `factory up` uses), the directory's domain and view, and P2-47's
 * team policy domain (`wirePolicy`), composed as `factory up` composes them in up-agents.ts; the
 * coordinator's `submitWorkItem`; SQLite for the concurrent case. Actions are the run commands
 * the server sends, each with the proof the server attaches (`authenticatedBy`).
 *
 * Stand-ins: the agents, gates and effectors are the engine's scripted ones (fixture.ts), and the
 * estimate is the fixture's $2 a run.
 */
import type {
  DirectoryAuthentication,
  FactoryEvent,
  GithubIdentity,
  Principal,
  Role,
  RunActionRequest,
} from "@agentrail/contracts";
import {
  type DirectorySnapshot,
  directoryDomain,
  directoryView,
  type TeamCommand,
} from "@agentrail/directory";
import { openSqlite } from "@agentrail/store";
import {
  type ApprovalPolicies,
  compileFactory,
  type RunCommand,
  runStream,
  userActor,
  type WorkflowEngineOptions,
} from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { approvalPolicies } from "../../approvals/src/index.ts";
import { budgetPolicy } from "../../budgets/src/index.ts";
import { wirePolicy } from "../../cli/src/up-policy.ts";
import { teamPolicyView } from "../../cli/src/up-wave4-budgets.ts";
import { factoryYaml, loadAgent, runnerYaml, setup } from "../../workflow/test/fixture.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

const person = (id: string): Principal => ({ kind: "user", id });
const github = (login: string, id: number): GithubIdentity & { id: number } => ({
  kind: "github",
  login,
  id,
});
const OLIVIA = person("olivia.owner");
const ADA = person("ada.admin");
const PRIYA = person("priya.patel");
const MAX = person("max.maintainer");
const RHEA = person("rhea.reviewer");
const PROOF = {
  olivia: github("olivia", 1),
  ada: github("ada", 7),
  priya: github("priya", 2),
  max: github("max", 4),
  rhea: github("rhea", 3),
  socket: { kind: "owner_socket" },
} as const satisfies Record<string, DirectoryAuthentication>;

const ofType = (events: FactoryEvent[], type: string) => events.filter((e) => e.type === type);

/**
 * A team's coordinator: the repository's own budgets (`factory`), the platform group's budgets
 * on acme/* (`group`), and the people of ADR-0015's roles.
 */
async function team(
  options: {
    budgets?: Record<string, unknown>;
    groupBudgets?: { daily?: { maxCostUsd: number }; monthly?: { maxCostUsd: number } };
    sqlite?: boolean;
  } = {},
) {
  const compiled = await compileFactory(
    [factoryYaml(options.budgets === undefined ? {} : { budgets: options.budgets }), runnerYaml],
    { loadAgent },
  );
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  const policy = wirePolicy();
  const directory: NonNullable<WorkflowEngineOptions["directory"]> = {
    domain: directoryDomain(),
    view: (views) =>
      views.directory ? directoryView(views.directory as DirectorySnapshot) : undefined,
    approvals: (d) => approvalPolicies({ directory: d }) as ApprovalPolicies,
  };
  const t = await setup({
    factory: compiled.value,
    budget: budgetPolicy(),
    ...(options.sqlite ? { store: await openSqlite(sqliteOpen, ":memory:") } : {}),
    engine: {
      directory,
      domains: policy.domains,
      teamPolicy: { view: teamPolicyView },
    } as never,
  });
  let keys = 0;
  const admin = async (command: TeamCommand) => {
    const result = await t.engine.core.handle({
      key: `directory:${++keys}`,
      stream: "directory",
      actor: userActor(OLIVIA),
      body: { ...command, authenticatedBy: PROOF.socket } as never,
    });
    if (!result.ok) throw new Error(result.error);
  };
  await admin({ kind: "initialize", id: OLIVIA.id, github: { ...PROOF.olivia } });
  const add = (who: Principal, roles: Role[], identities: GithubIdentity[]) =>
    admin({ kind: "add_user", user: { id: who.id, roles, identities } });
  await add(ADA, ["admin"], [PROOF.ada]);
  await add(PRIYA, ["requester"], [PROOF.priya]);
  await add(MAX, ["maintainer"], [PROOF.max]);
  await add(RHEA, ["approver"], [PROOF.rhea]);
  await admin({
    kind: "put_group",
    group: {
      id: "platform",
      members: [MAX.id, PRIYA.id],
      repos: ["acme/*"],
      ...(options.groupBudgets === undefined ? {} : { budgets: options.groupBudgets }),
    },
  });
  /** A run action as the server sends it: the actor and the proof it authenticated with. */
  const act = async (
    runId: string,
    action: RunActionRequest,
    actor: Principal,
    proof?: DirectoryAuthentication,
    key = `action:${++keys}`,
  ) => {
    const body: RunCommand = {
      type: "action",
      action,
      actor,
      ...(proof ? { authenticatedBy: proof } : {}),
    };
    const preview = await t.engine.preview(runId, body, userActor(actor));
    if ("refusal" in preview) return preview.refusal.code;
    const result = await t.engine.handle({
      key,
      stream: runStream(runId),
      actor: userActor(actor),
      body: body as never,
    });
    if (!result.ok) throw new Error(result.error);
    return "ok";
  };
  let runs = 0;
  const submit = () => {
    runs += 1;
    return t.submit({ requester: PRIYA, dedupeKey: `acme/app#${runs}`, title: `Work ${runs}` });
  };
  const reserved = async (runId: string) =>
    ofType(await t.events(runId), "budget.reserved").map(
      (e) => e.payload as Record<string, unknown>,
    );
  const blockedOn = async (runId: string) => {
    const v = await t.view(runId);
    return v.status === "blocked" &&
      v.current.kind === "blocked" &&
      v.current.reason === "budget_exceeded"
      ? (v.current as { budget?: { scope: { kind: string; id?: string }; window: string } }).budget
      : undefined;
  };
  return { t, act, submit, admin, reserved, blockedOn };
}

const over = (reason = "Release week: the fix can't wait for the window."): RunActionRequest => ({
  kind: "retry",
  overBudget: { reason },
});

describe("P2-50 budgets: starting a run over budget", () => {
  it("a requester retries their own run over budget, over the repository's window and over a group's: not_eligible, nothing reserved", async () => {
    // The repository's daily budget fits one $2 run.
    const repo = await team({ budgets: { daily: { max_cost_usd: 3 } } });
    await repo.submit();
    const second = await repo.submit();
    expect(await repo.blockedOn(second)).toMatchObject({ scope: { kind: "factory" } });
    expect(await repo.act(second, over(), PRIYA, PROOF.priya)).toBe("not_eligible");
    // The same retry, sent again under the same key, and again as a plain retry: still blocked.
    expect(await repo.act(second, { kind: "retry" }, PRIYA, PROOF.priya)).toBe("ok");
    expect(await repo.reserved(second)).toEqual([]);
    expect(await repo.blockedOn(second)).toMatchObject({ scope: { kind: "factory" } });
    // Control: the repository's window is the maintainers'.
    expect(await repo.act(second, over(), MAX, PROOF.max)).toBe("ok");
    expect(await repo.reserved(second)).toMatchObject([
      { override: { scope: { kind: "factory" }, window: "daily" } },
    ]);

    // A group's window.
    const group = await team({ groupBudgets: { daily: { maxCostUsd: 3 } } });
    await group.submit();
    const blocked = await group.submit();
    expect(await group.blockedOn(blocked)).toMatchObject({
      scope: { kind: "group", id: "platform" },
    });
    expect(await group.act(blocked, over(), PRIYA, PROOF.priya)).toBe("not_eligible");
    expect(await group.reserved(blocked)).toEqual([]);
    expect(await group.act(blocked, over(), ADA, PROOF.ada)).toBe("ok");
    expect(await group.reserved(blocked)).toHaveLength(1);
  });

  it("a maintainer retries over a group's window, alone and behind a window of their own: refused at the group's, nothing reserved", async () => {
    const g = await team({
      budgets: { daily: { max_cost_usd: 3 } },
      groupBudgets: { daily: { maxCostUsd: 3 } },
    });
    await g.submit();
    const blocked = await g.submit();
    // Admission's order: the group's window refuses first.
    expect(await g.blockedOn(blocked)).toMatchObject({ scope: { kind: "group" } });
    expect(await g.act(blocked, over(), MAX, PROOF.max)).toBe("not_eligible");
    expect(await g.reserved(blocked)).toEqual([]);

    // Behind a window the maintainer owns: the workflow's window refuses first (admission's
    // order: workflow, group, factory, team), the group's would refuse next. The maintainer
    // passes their own and stops at the group's, which blocks the run for its owner.
    const h = await team({
      budgets: { workflows: { "dev.issue-to-pr": { daily: { max_cost_usd: 3 } } } },
      groupBudgets: { daily: { maxCostUsd: 3 } },
    });
    await h.submit();
    const second = await h.submit();
    expect((await h.blockedOn(second))?.scope.kind).toBe("workflow");
    expect(await h.act(second, over(), MAX, PROOF.max)).toBe("ok");
    expect(await h.reserved(second)).toEqual([]);
    expect(await h.blockedOn(second)).toMatchObject({ scope: { kind: "group", id: "platform" } });
    // Control: the admin owns every window, and one retry passes them all.
    expect(await h.act(second, over(), ADA, PROOF.ada)).toBe("ok");
    expect(await h.reserved(second)).toHaveLength(1);
  });

  it("an over-budget retry whose proof names someone else, a short reason, and one on a run that isn't blocked: refused", async () => {
    const r = await team({ budgets: { daily: { max_cost_usd: 3 } } });
    const first = await r.submit();
    const second = await r.submit();
    // The maintainer's name, the requester's proof (and no proof at all).
    expect(await r.act(second, over(), MAX, PROOF.priya)).toBe("not_eligible");
    expect(await r.act(second, over(), MAX)).toBe("not_eligible");
    // The approver isn't a steerer of the run at all.
    expect(await r.act(second, over(), RHEA, PROOF.rhea)).toBe("not_eligible");
    expect(await r.act(second, over("now"), MAX, PROOF.max)).toBe("reason_required");
    expect(await r.act(first, over(), MAX, PROOF.max)).toBe("not_applicable");
    expect(await r.reserved(second)).toEqual([]);
    expect(await r.blockedOn(second)).toMatchObject({ scope: { kind: "factory" } });
  });

  it("an over-budget retry replayed under its key: one reservation", async () => {
    const r = await team({ budgets: { daily: { max_cost_usd: 3 } } });
    await r.submit();
    const second = await r.submit();
    expect(await r.act(second, over(), MAX, PROOF.max, "replayed")).toBe("ok");
    // Sent again with the same key: the engine answers from the receipt.
    const again = await r.t.engine.handle({
      key: "replayed",
      stream: runStream(second),
      actor: userActor(MAX),
      body: { type: "action", action: over(), actor: MAX, authenticatedBy: PROOF.max } as never,
    });
    expect(again.ok).toBe(true);
    expect(await r.reserved(second)).toHaveLength(1);
  });
});

describe("P2-50 budgets: two runs at once against one remaining limit (SQLite)", () => {
  for (const scope of ["factory", "group"] as const) {
    it(`five submits at once into a ${scope} window with room for two: exactly two reserve, three block naming it`, async () => {
      const w = await team({
        sqlite: true,
        ...(scope === "factory"
          ? { budgets: { daily: { max_cost_usd: 4.5 } } }
          : { groupBudgets: { daily: { maxCostUsd: 4.5 } } }),
      });
      const runs = await Promise.all(Array.from({ length: 5 }, () => w.submit()));
      const held = await Promise.all(runs.map((id) => w.reserved(id)));
      expect(held.filter((r) => r.length === 1)).toHaveLength(2);
      const blocks = await Promise.all(runs.map((id) => w.blockedOn(id)));
      expect(blocks.filter((b) => b?.scope.kind === scope)).toHaveLength(3);
      // The book agrees: $4 held, never more than the limit.
      const book = await w.t.engine.budgetBook();
      const total = book.reservations().reduce((n, r) => n + r.usd, 0);
      expect(total).toBe(4);
      expect((await w.t.checkLog()).matches).toBe(true);
    });
  }
});

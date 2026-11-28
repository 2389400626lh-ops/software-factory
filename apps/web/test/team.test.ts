/**
 * Phase 2 in the web app (P2-22): roles and what each may do (ADR-0015), the node that answered
 * and the replica banner (ADR-0013), the team routes over HTTP, the team-mode demo, and the run
 * blocked as `outcome_unknown` with its retry under the effect's own key (ADR-0018). Solo mode
 * must change nothing: `narrow` hands back the very same capabilities.
 */
import type {
  AccessAction,
  AccessError,
  MeResponse,
  NodeView,
  Role,
  RunActionRequest,
  RunDetailResponse,
} from "@agentrail/contracts";
import { TEAM_API_ROUTES, validateRef } from "@agentrail/contracts";
import fc from "fast-check";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { BlockedActions } from "../src/components/agent/BlockedActions.tsx";
import { RetryEffectBody, RetryEffectFooter } from "../src/components/agent/RetryEffect.tsx";
import { AccessRefused, refusedText } from "../src/components/team/AccessRefused.tsx";
import { NodesTable, sortNodes } from "../src/components/team/NodesTable.tsx";
import { ReplicaBannerView } from "../src/components/team/ReplicaBanner.tsx";
import { identityText, impliedRoles, TeamView } from "../src/components/team/TeamView.tsx";
import { toActionRequest } from "../src/data/actions.ts";
import { ALL_ACTIONS, FULL_CAPABILITIES, NO_TEAM, NOT_AVAILABLE } from "../src/data/client.ts";
import { blockedEffectOf, toInboxItem, toRunDetail } from "../src/data/contract-map.ts";
import { createDemoBackend } from "../src/data/demo/backend.ts";
import {
  demoRuns,
  type Log,
  OWNER,
  outcomeUnknownRun,
  UNKNOWN_EFFECT_KEY,
} from "../src/data/demo/scenarios.ts";
import { DEMO_DIRECTORY, demoDirectory, demoNodes, demoNodeView } from "../src/data/demo/team.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import {
  AGENT_CAPABILITIES,
  connectHttpClient,
  createHttpClient,
  TEAM_ROUTES,
} from "../src/data/http-client.ts";
import { fixtureMode, selectClient } from "../src/data/select.ts";
import {
  accessMessage,
  actionsOf,
  expandRoles,
  mayAct,
  mayCreateWork,
  maySeeIdentities,
  maySeeNodes,
  narrow,
  ROLES,
  replicaBanner,
  soloViewer,
  type Viewer,
  viewerOf,
} from "../src/model/access.ts";
import { approvalAvailability, rowDecision } from "../src/model/decisions.ts";
import {
  blockedActions,
  type EffectKey,
  effectKeyOf,
  noRetryReason,
  retryActionOf,
  retryable,
} from "../src/model/phase.ts";
import { navItems } from "../src/shell/nav.ts";
import { exampleEvents, exampleInbox, exampleLedger, exampleRuns } from "./contract-fixtures.ts";
import { FakeEventSource, type FakeState, fakeFetch } from "./fake-server.ts";
import { manualScheduler, NOW } from "./helpers.ts";

const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);

const team = (id: string, roles: Role[]): Viewer => ({
  mode: "team",
  id,
  roles,
  can: actionsOf(roles),
});

/* ------------------------------------------------------------------ roles */

describe("roles and what they permit (ADR-0015's table)", () => {
  const TABLE: Record<Role, AccessAction[]> = {
    viewer: ["read"],
    requester: ["read", "work_items.create", "runs.act_own"],
    approver: ["read", "approvals.decide", "runs.revert"],
    maintainer: [
      "read",
      "read_restricted",
      "work_items.create",
      "runs.act_own",
      "runs.act_any",
      "approvals.decide",
      "runs.revert",
      "gates.operate",
      "workflows.propose",
    ],
    admin: [
      "read",
      "read_restricted",
      "work_items.create",
      "runs.act_own",
      "runs.act_any",
      "approvals.decide",
      "runs.revert",
      "gates.operate",
      "workflows.propose",
      "directory.manage",
      "team_policy.manage",
      "connections.manage",
      "nodes.manage",
    ],
  };

  for (const role of ROLES)
    it(`${role} may do exactly what the table says`, () => {
      expect([...actionsOf([role])].sort()).toEqual([...TABLE[role]].sort());
    });

  it("expands implications: admin is every role; requester and approver are a typical engineer", () => {
    expect([...expandRoles(["admin"])].sort()).toEqual([...ROLES].sort());
    expect([...expandRoles(["requester", "approver"])].sort()).toEqual([
      "approver",
      "requester",
      "viewer",
    ]);
    expect(impliedRoles(["maintainer"])).toEqual(["approver", "requester", "viewer"]);
  });

  it("reads GET me: a bare principal is solo; team mode takes `can`, or expands the roles", () => {
    const bare: MeResponse = { kind: "user", id: "alice" };
    expect(viewerOf(bare)).toEqual({ mode: "solo", id: "alice", roles: [] });
    const withCan = viewerOf({
      kind: "user",
      id: "priya.nair",
      mode: "team",
      roles: ["requester"],
      can: ["read", "runs.act_own"],
      via: "tailnet",
    });
    expect([...(withCan.can ?? [])]).toEqual(["read", "runs.act_own"]);
    expect(withCan.via).toBe("tailnet");
    const noCan = viewerOf({ kind: "user", id: "jun.kato", mode: "team", roles: ["maintainer"] });
    expect(noCan.can?.has("runs.act_any")).toBe(true);
    expect(noCan.can?.has("directory.manage")).toBe(false);
  });
});

/* ------------------------------------------------------------------ buttons by role */

describe("narrow: the buttons a viewer gets", () => {
  const caps = AGENT_CAPABILITIES;
  const kinds = (c: typeof caps) => [...c.actions].sort();

  it("solo: the very same capabilities, so nothing about Phase 1 changes", () => {
    expect(narrow(caps, soloViewer("u_avery"), undefined, "u_marco")).toBe(caps);
    expect(narrow(FULL_CAPABILITIES, soloViewer("x"), { id: "n", role: "solo" })).toBe(
      FULL_CAPABILITIES,
    );
    expect(narrow(caps, soloViewer("x"), { id: "c", role: "coordinator" })).toBe(caps);
  });

  it("a requester steers their own run, not someone else's, and never operates gates", () => {
    const marco = team("u_marco", ["requester"]);
    const own = narrow(caps, marco, undefined, "u_marco");
    expect(kinds(own)).toEqual(["answer", "cancel", "guide", "retry"]);
    // They may still withdraw their own request (reject, with a reason)
    expect(own.decide).toBe(true);
    const other = narrow(caps, marco, undefined, "u_priya");
    expect(kinds(other)).toEqual([]);
    expect(other.decide).toBe(false);
    expect(other.why?.act).toMatch(/someone else's run/);
    expect(other.why?.decide).toMatch(/approver role/);
  });

  it("an approver decides and reverts; a maintainer does everything; a viewer nothing", () => {
    const approver = narrow(caps, team("u_priya", ["approver"]), undefined, "u_marco");
    expect(approver.decide).toBe(true);
    expect(kinds(approver)).toEqual(["revert"]);
    const maintainer = narrow(caps, team("u_jun", ["maintainer"]), undefined, "u_marco");
    expect(kinds(maintainer)).toEqual(kinds(caps));
    expect(maintainer.why).toBeUndefined();
    const viewer = narrow(caps, team("u_sam", ["viewer"]), undefined, "u_marco");
    expect(viewer.decide).toBe(false);
    expect(viewer.bulkApprove).toBe(false);
    expect(kinds(viewer)).toEqual([]);
    // The refusal says why in the viewer's terms, not "this server only verifies"
    expect(approvalAvailability(undefined, viewer).enabled).toBe(false);
    const row = rowDecision({ section: "approvals", approval: undefined }, "approve", viewer);
    expect(row).toEqual({ enabled: false, reason: "Deciding approvals needs the approver role" });
  });

  it("a read replica takes no action from anyone, and says where to go", () => {
    const replica: NodeView = {
      id: "laptop",
      role: "replica",
      coordinator: "coord",
      coordinatorUrl: "https://factory.example.test",
    };
    for (const v of [soloViewer("u_avery"), team("u_avery", ["admin"])]) {
      const c = narrow(caps, v, replica);
      expect(c.decide).toBe(false);
      expect(c.bulkApprove).toBe(false);
      expect(c.actions.size).toBe(0);
      expect(c.why?.act).toBe(
        "This is a read-only replica: act on the coordinator (https://factory.example.test)",
      );
      expect(mayCreateWork(v, replica)).toBe(false);
    }
  });

  it("never grants what the client can't do, and a maintainer always gets all of it", () => {
    const role = fc.constantFrom<Role>(...ROLES);
    fc.assert(
      fc.property(
        fc.uniqueArray(role, { maxLength: 3 }),
        fc.constantFrom("u_a", "u_b"),
        fc.subarray([...ALL_ACTIONS]),
        (roles, requester, actions) => {
          const client = { ...FULL_CAPABILITIES, actions: new Set(actions) };
          const v = team("u_a", roles);
          const got = narrow(client, v, undefined, requester);
          for (const k of got.actions) expect(client.actions.has(k)).toBe(true);
          for (const k of got.actions) expect(mayAct(v, k, requester)).toBe(true);
          if (expandRoles(roles).has("maintainer")) {
            const gated = actions.filter((k) => k !== "connect");
            for (const k of gated) expect(got.actions.has(k)).toBe(true);
          }
          if (!expandRoles(roles).has("approver") && requester !== "u_a")
            expect(got.decide).toBe(false);
        },
      ),
    );
  });

  it("the team screens: Team for members, Nodes for maintainers, neither in solo mode", () => {
    const paths = (v?: Viewer) => navItems(AGENT_CAPABILITIES, v).map((n) => n.to);
    expect(paths()).not.toContain("/team");
    expect(paths(soloViewer("u_avery"))).toEqual(paths());
    expect(paths(team("u_marco", ["requester"]))).toContain("/team");
    expect(paths(team("u_marco", ["requester"]))).not.toContain("/nodes");
    expect(paths(team("u_jun", ["maintainer"]))).toContain("/nodes");
    expect(maySeeIdentities(team("u_priya", ["approver"]))).toBe(false);
    expect(maySeeIdentities(team("u_jun", ["maintainer"]))).toBe(true);
    expect(maySeeNodes(soloViewer("x"))).toBe(false);
  });

  it("access refusals read as sentences, naming the role or the coordinator", () => {
    const e = (over: Partial<AccessError>): AccessError => ({
      ok: false,
      error: "x",
      code: "role_required",
      ...over,
    });
    expect(accessMessage(e({ needs: ["approver", "maintainer"] }))).toBe(
      "Your role doesn't allow this: it needs approver or maintainer",
    );
    expect(
      accessMessage(
        e({ code: "read_only_replica", coordinator: { node: "c", url: "https://c.test" } }),
      ),
    ).toBe("This is a read-only replica: act on the coordinator (https://c.test)");
  });
});

/* ------------------------------------------------------------------ the replica banner */

describe("the replica banner (ADR-0013)", () => {
  const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

  it("shows nothing on a solo factory or a coordinator", () => {
    expect(replicaBanner(undefined, NOW)).toBeUndefined();
    expect(replicaBanner({ id: "s", role: "solo" }, NOW)).toBeUndefined();
    expect(replicaBanner({ id: "c", role: "coordinator" }, NOW)).toBeUndefined();
  });

  it("says it is still copying history while the baseline is copying", () => {
    const b = replicaBanner(demoNodeView("copying", NOW), NOW);
    expect(b).toMatchObject({
      state: "copying",
      headline: "Still copying history from the coordinator",
      coordinator: { node: "coordinator-demo", url: "https://factory.example.test" },
    });
    const markup = html(createElement(ReplicaBannerView, { banner: b as never }));
    expect(markup).toContain('data-replica="copying"');
    expect(markup).toContain("Still copying history from the coordinator");
    expect(markup).toContain('href="https://factory.example.test"');
  });

  it("says how stale it is: the last page's age and the commits behind", () => {
    const fresh = replicaBanner(
      { id: "r", role: "replica", baseline: "complete", syncedAt: at(5_000), lagCommits: 0 },
      NOW,
    );
    expect(fresh).toMatchObject({ state: "fresh", headline: "Read-only replica" });
    expect(fresh?.detail).toBe("synced 5s ago. Actions go to the coordinator.");
    const behind = replicaBanner(demoNodeView("replica", NOW), NOW);
    expect(behind?.state).toBe("stale");
    expect(behind?.detail).toBe(
      "synced 3 min ago · 12 commits behind. Actions go to the coordinator.",
    );
    const old = replicaBanner(
      { id: "r", role: "replica", baseline: "complete", syncedAt: at(3 * 3_600_000) },
      NOW,
    );
    expect(old?.detail).toMatch(/^synced 3 h ago/);
    expect(replicaBanner({ id: "r", role: "replica" }, NOW)?.detail).toMatch(/^never synced/);
    // A whole copy without a kept time has synced; when is unknown (P2-R2e E4).
    const unknown = replicaBanner({ id: "r", role: "replica", baseline: "complete" }, NOW);
    expect(unknown?.detail).toMatch(/^last sync time unknown/);
    expect(unknown?.state).toBe("stale");
  });
});

/* ------------------------------------------------------------------ over HTTP */

const ME_TEAM: MeResponse = {
  kind: "user",
  id: "u_priya",
  displayName: "Priya Nair",
  mode: "team",
  roles: ["requester", "approver"],
  can: [...actionsOf(["requester", "approver"])],
  via: "tailnet",
};

function teamState(over: Partial<FakeState> = {}): FakeState {
  return {
    health: {
      ok: true,
      version: "0.2.0-test",
      mode: "local",
      capabilities: ["agents", "verify"],
      node: { id: "coord", role: "coordinator", epoch: 1 },
    },
    me: ME_TEAM,
    runs: exampleRuns,
    details: new Map(),
    inbox: exampleInbox,
    ledger: exampleLedger,
    events: exampleEvents,
    team: { directory: demoDirectory(false), nodes: demoNodes(NOW) },
    ...over,
  };
}

describe("the team routes over HTTP", () => {
  beforeEach(() => FakeEventSource.reset());

  it("restates TEAM_API_ROUTES exactly, and keeps them out of API v0's routes", () => {
    expect(TEAM_ROUTES).toEqual(TEAM_API_ROUTES);
  });

  it("knows the viewer from GET me, and the node from GET health", async () => {
    const server = fakeFetch(teamState());
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    if (!r.ok) throw new Error(r.error);
    expect(r.client.viewer()).toMatchObject({ mode: "team", id: "u_priya", via: "tailnet" });
    expect(r.client.viewer().can?.has("approvals.decide")).toBe(true);
    expect(await r.client.node()).toEqual({ id: "coord", role: "coordinator", epoch: 1 });
  });

  it("reads the directory and the nodes from their routes", async () => {
    const server = fakeFetch(teamState());
    const c = createHttpClient({ fetch: server.fetch, EventSource: FakeEventSource, me: ME_TEAM });
    const d = await c.getDirectory();
    expect(d.ok && d.value.view).toBe("public");
    const n = await c.listNodes();
    expect(n.ok && n.value.map((x) => x.id)).toEqual([
      "mini-1",
      "mini-2",
      "jun-laptop",
      "build-old",
    ]);
    expect(server.hits.map((h) => h.route)).toEqual(["users", "nodes"]);
  });

  it("asks nothing in solo mode: there is no team", async () => {
    const server = fakeFetch(
      teamState({ team: undefined, health: { ok: true, version: "0.1.0", mode: "local" } }),
    );
    const c = createHttpClient({
      fetch: server.fetch,
      EventSource: FakeEventSource,
      me: { kind: "user", id: "alice" },
    });
    expect(c.viewer()).toEqual({ mode: "solo", id: "alice", roles: [] });
    expect(await c.getDirectory()).toEqual({ ok: false, error: NO_TEAM });
    expect(await c.listNodes()).toEqual({ ok: false, error: NO_TEAM });
    expect(await c.node()).toBeUndefined();
    expect(server.hits.map((h) => h.route)).toEqual(["health"]);
  });

  it("says a 403 in the viewer's terms", async () => {
    const refusal: AccessError = {
      ok: false,
      error: "role required",
      code: "role_required",
      needs: ["maintainer"],
    };
    const server = fakeFetch(
      teamState({ refuse: { routes: ["nodes", "runActions"], status: 403, error: refusal } }),
    );
    const c = createHttpClient({
      fetch: server.fetch,
      EventSource: FakeEventSource,
      me: ME_TEAM,
      capabilities: AGENT_CAPABILITIES,
    });
    expect(await c.listNodes()).toEqual({
      ok: false,
      error: "Your role doesn't allow this: it needs maintainer",
    });
    expect(await c.act("r_1", { kind: "cancel" })).toEqual({
      ok: false,
      error: "Your role doesn't allow this: it needs maintainer",
    });
  });

  it("a browser without a session is told to sign in, not shown the demo", async () => {
    const access: AccessError = { ok: false, error: "no session", code: "unauthenticated" };
    const server = fakeFetch(teamState({ refuse: { routes: ["me"], status: 401, error: access } }));
    const r = await selectClient({ search: "", fetch: server.fetch, EventSource: FakeEventSource });
    expect(r.source).toBe("refused");
    if (r.source !== "refused") return;
    expect(r.access.code).toBe("unauthenticated");
    const markup = html(createElement(AccessRefused, { access: r.access, health: r.health }));
    expect(markup).toContain("Sign in to this factory");
    expect(markup).toContain("factory login");
  });

  it("a replica still copying history says so, and links the coordinator", async () => {
    const access: AccessError = {
      ok: false,
      error: "syncing",
      code: "replica_syncing",
      coordinator: { node: "coord", url: "https://factory.example.test" },
    };
    const health = { ...teamState().health, node: demoNodeView("copying", NOW) };
    const server = fakeFetch(
      teamState({ health, refuse: { routes: ["me"], status: 503, error: access } }),
    );
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.refused?.access.code).toBe("replica_syncing");
    expect(refusedText(access, health, NOW)).toMatchObject({
      title: "Still copying history from the coordinator",
      coordinator: "https://factory.example.test",
    });
  });

  it("a server that is simply down still falls back to the demo", async () => {
    const server = fakeFetch(teamState(), { fail: 502 });
    const r = await selectClient({ search: "", fetch: server.fetch, EventSource: FakeEventSource });
    expect(r.source).toBe("fixtures");
  });
});

/* ------------------------------------------------------------------ outcome_unknown */

describe("a run blocked as outcome_unknown, and its retry (ADR-0018)", () => {
  const phase2 = () => {
    const log: Log = { next: 1 };
    return createDemoBackend({
      now: () => NOW,
      log,
      runs: [...demoRuns(NOW, log), outcomeUnknownRun(NOW, log)],
    });
  };

  it("is valid v1beta1, and only the team demo has it", () => {
    const b = phase2();
    const d = b.detail("r_a18", OWNER);
    if (!d) throw new Error("no r_a18");
    const v = (ref: string, doc: unknown) => {
      const r = validateRef(ref, doc);
      if (!r.ok) throw new Error(`${ref}: ${JSON.stringify(r.errors.slice(0, 3))}`);
    };
    v("run-summary.schema.json", d.run);
    for (const e of d.events) v("events.schema.json", e);
    for (const i of b.inbox(OWNER)) v("inbox-item.schema.json", i);
    expect(createDemoBackend({ now: () => NOW }).has("r_a18")).toBe(false);
  });

  it("maps the effect's key from the block, onto the run and its retry", () => {
    const d = phase2().detail("r_a18", OWNER);
    if (!d) throw new Error("no r_a18");
    expect(blockedEffectOf(d.events)).toBe(UNKNOWN_EFFECT_KEY);
    const run = toRunDetail(d);
    expect(run.blocked).toMatchObject({ reason: "outcome_unknown", effect: UNKNOWN_EFFECT_KEY });
    expect(retryActionOf(run)).toEqual({ kind: "retry", effect: UNKNOWN_EFFECT_KEY });
    const retry = toActionRequest(retryActionOf(run) ?? { kind: "retry" });
    expect(retry).toEqual({ ok: true, request: { kind: "retry", effect: UNKNOWN_EFFECT_KEY } });
    // A plain retry stays plain
    expect(toActionRequest({ kind: "retry" })).toEqual({ ok: true, request: { kind: "retry" } });
  });

  it("offers Check, then retry in the run, saying what the lookup does and the duplicate it can miss", () => {
    const run = toRunDetail(phase2().detail("r_a18", OWNER) as never);
    const actions = blockedActions(run, ALL_ACTIONS);
    expect(actions[0]).toMatchObject({ id: "retry", label: "Check, then retry" });
    expect(actions[0]?.hint).toContain(UNKNOWN_EFFECT_KEY);
    const markup = html(
      createElement(BlockedActions, {
        reason: "outcome_unknown",
        label: "outcome unknown",
        detail: run.blocked?.detail ?? "",
        actions,
        onAction: () => {},
      }),
    );
    expect(markup).toContain('data-blocked-reason="outcome_unknown"');
    expect(markup).toContain(">Check, then retry<");
    // ADR-0018: a provider that commits after the ambiguity wait is missed, so no promise
    expect(markup).not.toContain("can&#x27;t happen twice");
    expect(actions[0]?.hint).toContain("same idempotency key");
    expect(actions[0]?.hint).toContain("the effect happens twice");
  });

  it("is an Inbox item for the owner, and retrying with the key unblocks it", () => {
    const b = phase2();
    const item = b.inbox(OWNER).find((i) => i.run.id === "r_a18");
    expect(item && toInboxItem(item)).toMatchObject({
      section: "blocked",
      blocked: { reason: "outcome_unknown" },
    });
    expect(item?.actions?.[0]).toMatchObject({ id: "retry", label: "Check, then retry" });
    const wrong: RunActionRequest = { kind: "retry", effect: "r_a18:open_pr:1:other.effect" };
    expect(b.act("r_a18", wrong, OWNER)).toMatchObject({ ok: false, code: "not_applicable" });
    expect(b.act("r_a18", { kind: "retry", effect: UNKNOWN_EFFECT_KEY }, OWNER)).toEqual({
      ok: true,
    });
    expect(b.detail("r_a18", OWNER)?.run.status).toBe("queued");
  });

  it("goes over HTTP with the effect's key in the body", async () => {
    const s = {
      ...teamState(),
      me: { kind: "user", id: "u_avery" } as MeResponse,
      agent: phase2(),
    };
    const server = fakeFetch(s);
    const c = createHttpClient({
      fetch: server.fetch,
      EventSource: FakeEventSource,
      me: s.me,
      capabilities: AGENT_CAPABILITIES,
    });
    const run = await c.getRun("r_a18");
    if (!run) throw new Error("no r_a18");
    const retry = retryActionOf(run);
    if (!retry) throw new Error("no key on r_a18");
    expect(await c.act("r_a18", retry)).toEqual({ ok: true, value: undefined });
    expect(server.actions).toEqual([
      { runId: "r_a18", body: { kind: "retry", effect: UNKNOWN_EFFECT_KEY } },
    ]);
  });
});

/* ------------------------------------------------------------------ outcome_unknown: the retry dialog */

describe("retrying an effect whose outcome is unknown sends only the key the person reviewed (P2-R2a M4)", () => {
  const phase2 = () => {
    const log: Log = { next: 1 };
    return createDemoBackend({
      now: () => NOW,
      log,
      runs: [...demoRuns(NOW, log), outcomeUnknownRun(NOW, log)],
    });
  };
  const detail = () => {
    const d = phase2().detail("r_a18", OWNER);
    if (!d) throw new Error("no r_a18");
    return d;
  };
  /** The same block, with no effect key recorded (`blockedEffectOf` found none). */
  const withoutKey = <T extends { blocked?: { effect?: string } | undefined }>(run: T): T => {
    if (!run.blocked) return run;
    const { effect: _key, ...rest } = run.blocked;
    return { ...run, blocked: rest };
  };
  /** The run moved on while the dialog was open: now blocked on its budget instead. */
  const moved = (): RunDetailResponse => {
    const d = detail();
    return {
      ...d,
      run: {
        ...d.run,
        status: "blocked",
        blocked: { reason: "budget_exceeded" },
      },
      events: d.events.filter((e) => e.type !== "run.status_changed"),
    };
  };
  /** The Inbox dialog, as InboxScreen drives it: the key from the run fetched on opening. */
  async function dialogKey(c: ReturnType<typeof createHttpClient>): Promise<EffectKey> {
    return c.getRun("r_a18").then(
      (run) => effectKeyOf(run),
      () => effectKeyOf(undefined, true),
    );
  }
  /** "Check, then retry" pressed: the footer's button, as the dialog renders it. */
  function press(effect: EffectKey, onSend: (key: string) => void) {
    const footer = RetryEffectFooter({ effect, onClose: () => {}, onSend }) as ReactElement<{
      children: ReactElement<{ onClick: () => void; disabled?: boolean }>[];
    }>;
    const button = footer.props.children[1];
    if (!button) throw new Error("no button");
    button.props.onClick();
    return button.props.disabled === true;
  }
  const httpClient = (s: FakeState, opts: { fail?: number } = {}) => {
    const server = fakeFetch(s, opts);
    const c = createHttpClient({
      fetch: server.fetch,
      EventSource: FakeEventSource,
      me: s.me,
      capabilities: AGENT_CAPABILITIES,
    });
    return { server, c };
  };

  it("Inbox: the key fetched with the run is the one sent", async () => {
    const s = {
      ...teamState(),
      me: { kind: "user", id: "u_avery" } as MeResponse,
      agent: phase2(),
    };
    const { server, c } = httpClient(s);
    const effect = await dialogKey(c);
    expect(effect).toEqual({ state: "ready", key: UNKNOWN_EFFECT_KEY });
    const sent: string[] = [];
    expect(press(effect, (k) => sent.push(k))).toBe(false);
    expect(sent).toEqual([UNKNOWN_EFFECT_KEY]);
    expect(await c.act("r_a18", { kind: "retry", effect: sent[0] as string })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(server.actions).toEqual([
      { runId: "r_a18", body: { kind: "retry", effect: UNKNOWN_EFFECT_KEY } },
    ]);
  });

  it("Inbox: the run fetch failed: the button stays disabled and nothing is sent", async () => {
    const { server, c } = httpClient(teamState(), { fail: 500 });
    const effect = await dialogKey(c);
    expect(effect.state).toBe("unavailable");
    const sent: string[] = [];
    expect(press(effect, (k) => sent.push(k))).toBe(true);
    expect(sent).toEqual([]);
    expect(server.actions).toEqual([]);
    const markup = html(createElement(RetryEffectBody, { effect }));
    expect(markup).toContain("data-retry-unavailable");
    expect(markup).toContain("couldn&#x27;t be loaded");
  });

  it("Inbox: the run moved to another retryable block: the button stays disabled", async () => {
    const s = teamState({ details: new Map([["r_a18", moved()]]) });
    const { server, c } = httpClient(s);
    const effect = await dialogKey(c);
    expect(effect).toMatchObject({ state: "unavailable" });
    const sent: string[] = [];
    expect(press(effect, (k) => sent.push(k))).toBe(true);
    expect(sent).toEqual([]);
    expect(server.actions).toEqual([]);
    expect(html(createElement(RetryEffectBody, { effect }))).toContain("The run has moved on");
  });

  it("Inbox: still loading, or a block that names no key: nothing to press", () => {
    expect(
      press({ state: "loading" }, () => {
        throw new Error("sent while loading");
      }),
    ).toBe(true);
    const run = toRunDetail(detail());
    const noKey = withoutKey(run);
    expect(effectKeyOf(noKey)).toMatchObject({ state: "unavailable" });
    expect(effectKeyOf(null)).toMatchObject({ state: "unavailable" });
  });

  it("Inbox: the dialog says what the lookup does and the late commit it can miss", () => {
    const markup = html(
      createElement(RetryEffectBody, { effect: { state: "ready", key: UNKNOWN_EFFECT_KEY } }),
    );
    expect(markup).not.toContain("can&#x27;t happen twice");
    expect(markup).toContain("same idempotency key");
    expect(markup).toContain("data-retry-gap");
    expect(markup).toContain("the effect happens twice");
    expect(markup).toContain(UNKNOWN_EFFECT_KEY);
  });

  it("run view: a block without a key offers no retry, and says why", () => {
    const run = toRunDetail(detail());
    const noKey = withoutKey(run);
    expect(retryActionOf(noKey)).toBeUndefined();
    expect(blockedActions(noKey, ALL_ACTIONS).map((a) => a.id)).not.toContain("retry");
    expect(noRetryReason(noKey)).toContain("can't be retried from here");
    // The keyed block retries by its key, and the hint is honest about the late commit
    expect(retryActionOf(run)).toEqual({ kind: "retry", effect: UNKNOWN_EFFECT_KEY });
    expect(noRetryReason(run)).toBeUndefined();
    expect(blockedActions(run, ALL_ACTIONS)[0]?.hint).toContain("the effect happens twice");
  });

  it("Runs list: an outcome_unknown run is never retried in bulk", () => {
    const run = toRunDetail(detail());
    expect(retryable([run])).toEqual([]);
  });
});

/* ------------------------------------------------------------------ the team demo */

describe("the team-mode demo", () => {
  const client = (opts: { node?: "replica" | "copying" } = {}) =>
    createFixtureClient({ scheduler: manualScheduler(), team: true, ...opts });

  it("is solo unless asked: no viewer roles, no node, no team, no new run", async () => {
    const solo = createFixtureClient({ scheduler: manualScheduler() });
    expect(solo.viewer()).toEqual({ mode: "solo", id: "u_avery", roles: [] });
    expect(await solo.node()).toBeUndefined();
    expect(await solo.getDirectory()).toEqual({ ok: false, error: NO_TEAM });
    expect((await solo.listRuns()).some((r) => r.id === "r_a18")).toBe(false);
    expect(fixtureMode("?data=fixtures")).toEqual({ team: false });
    expect(fixtureMode("?data=fixtures&team=1")).toEqual({ team: true });
    expect(fixtureMode("?data=fixtures&node=copying")).toEqual({ team: true, node: "copying" });
  });

  it("validates against user.schema.json, full and public", () => {
    for (const [ref, doc] of [
      ["user.schema.json#/$defs/Directory", DEMO_DIRECTORY],
      [
        "user.schema.json#/$defs/PublicDirectory",
        (({ view: _v, version: _x, ...d }) => d)(demoDirectory(false)),
      ],
    ] as const) {
      const r = validateRef(ref, doc);
      if (!r.ok) throw new Error(`${ref}: ${JSON.stringify(r.errors.slice(0, 3))}`);
    }
  });

  it("gives each person their roles, and identities only to those who may see them", async () => {
    const c = client();
    expect(c.viewer()).toMatchObject({
      mode: "team",
      id: "u_avery",
      roles: ["admin"],
      via: "owner_session",
    });
    const full = await c.getDirectory();
    expect(full.ok && full.value.view).toBe("full");
    c.setActingAs("u_priya");
    expect(c.viewer().roles).toEqual(["requester", "approver"]);
    const pub = await c.getDirectory();
    expect(pub.ok && pub.value.view).toBe("public");
    expect(pub.ok && pub.value.users.some((u) => "identities" in u)).toBe(false);
    expect(await c.listNodes()).toEqual({
      ok: false,
      error: "Your role doesn't allow this: it needs maintainer",
    });
    c.setActingAs("u_jun");
    const nodes = await c.listNodes();
    expect(nodes.ok && nodes.value.length).toBe(4);
    expect((await c.listRuns()).some((r) => r.id === "r_a18")).toBe(true);
  });

  it("refuses what a role can't do, as the server would", async () => {
    const c = client();
    c.setActingAs("u_sam");
    expect(await c.act("r_a07", { kind: "cancel" })).toEqual({
      ok: false,
      error: "Your role doesn't allow this: it needs requester or maintainer",
    });
    expect(await c.createWorkItem({ title: "Anything" })).toEqual({
      ok: false,
      error: "Your role doesn't allow this: it needs requester",
    });
    c.setActingAs("u_priya");
    expect(await c.act("r_a07", { kind: "cancel" })).toEqual({
      ok: false,
      error: "This is someone else's run: acting on it needs the maintainer role",
    });
    c.setActingAs("u_marco");
    // Marco requested r_a07: he may cancel his own run
    expect(await c.act("r_a07", { kind: "cancel" })).toEqual({ ok: true, value: undefined });
  });

  it("as a replica, answers stale and refuses every action", async () => {
    const c = client({ node: "replica" });
    expect((await c.node())?.role).toBe("replica");
    const r = await c.act("r_a18", { kind: "retry", effect: UNKNOWN_EFFECT_KEY });
    expect(r).toEqual({
      ok: false,
      error: "This is a read-only replica: act on the coordinator (https://factory.example.test)",
    });
  });
});

/* ------------------------------------------------------------------ rendering */

describe("the Team and Nodes screens' bodies", () => {
  it("shows identities in the full view only", () => {
    const admin = team("u_avery", ["admin"]);
    const full = html(createElement(TeamView, { directory: demoDirectory(true), viewer: admin }));
    expect(full).toContain('data-directory-view="full"');
    expect(full).toContain("<th>Identities</th>");
    expect(full).toContain("avery-demo");
    expect(full).toContain("login only");
    expect(full).toContain("data-team-manage");
    expect(full).toContain('data-user="u_lee" data-status="deactivated"');

    const priya = team("u_priya", ["requester", "approver"]);
    const pub = html(createElement(TeamView, { directory: demoDirectory(false), viewer: priya }));
    expect(pub).toContain('data-directory-view="public"');
    expect(pub).not.toContain("<th>Identities</th>");
    expect(pub).not.toContain("avery-demo");
    expect(pub).not.toContain("data-team-manage");
    expect(pub).toContain("shown to maintainers and admins");
    expect(pub).toContain('data-viewer-roles="requester approver"');
    expect(pub).toContain('data-group="demo/web"');
  });

  it("says each identity with its stable id", () => {
    expect(identityText({ kind: "github", login: "a", id: 7 })).toEqual({
      channel: "GitHub",
      account: "a",
      stable: "id 7",
    });
    expect(identityText({ kind: "slack", team: "T0", user: "U0" })).toEqual({
      channel: "Slack",
      account: "T0/U0",
    });
  });

  it("models only supported worker transports and personal replica owners", () => {
    for (const node of demoNodes(NOW)) {
      if (node.roles.includes("worker")) expect(node.transport).not.toBe("https");
      if (node.roles.includes("replica") && node.owner?.kind === "user") {
        const owner = DEMO_DIRECTORY.users.find((user) => user.id === node.owner?.id);
        expect(owner?.roles.some((role) => role === "maintainer" || role === "admin")).toBe(true);
      }
    }
  });

  it("tells a team with no nodes that agent runs wait for a worker", () => {
    const markup = html(createElement(NodesTable, { nodes: [], now: NOW }));
    expect(markup).toContain("In team mode, agent runs wait for a worker");
  });

  it("lists nodes connected first, with their leases", () => {
    const nodes = demoNodes(NOW);
    expect(sortNodes(nodes).map((n) => n.state)).toEqual([
      "connected",
      "connected",
      "stale",
      "gone",
    ]);
    const markup = html(createElement(NodesTable, { nodes, now: NOW }));
    expect(markup).toContain('data-node="mini-1" data-state="connected"');
    expect(markup).toContain("1 of 2 free");
    expect(markup).toContain("<code>r_a03</code>");
    expect(markup).toContain("Jun Kato");
    expect(markup).toContain("shared (tag:factory-worker)");
    expect(html(createElement(NodesTable, { nodes: [], now: NOW }))).toContain(
      "No workers or replicas yet",
    );
  });

  it("keeps NOT_AVAILABLE for a verify-only server, whatever the role", () => {
    const verify = { ...AGENT_CAPABILITIES, decide: false };
    expect(rowDecision({ section: "approvals" }, "approve", verify)).toEqual({
      enabled: false,
      reason: NOT_AVAILABLE,
    });
  });
});

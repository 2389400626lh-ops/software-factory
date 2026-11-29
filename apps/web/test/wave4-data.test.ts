/**
 * Wave 4 (P2-43), the data layer: the five new team routes (`teamPolicy`, `budgets`, `runPreviews`,
 * `runSession`, `findingsReports`), the ledger's `group` parameter, `guide` with `live` and `retry`
 * with `overBudget`, over the fake server (P2-47 serves them for real) and in the fixture client.
 * The permission table holds on both: live guidance for steerers only, "Start over budget" for the
 * window's owner only, the policy edited by admins only.
 */
import { createHash } from "node:crypto";
import type { SessionEvent, TeamPolicy } from "@agentrail/contracts";
import { validate, validateRef } from "@agentrail/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { NO_TEAM, NOT_SERVED } from "../src/data/client.ts";
import { BUDGET_RUN, SESSION_RUN } from "../src/data/demo/wave4.ts";
import {
  DEMO_POLICY,
  FINDINGS_JSON_HASH,
  FINDINGS_MARKDOWN_HASH,
} from "../src/data/demo/wave4-team.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { ledgerQuery } from "../src/data/http-client.ts";
import { CLOSED } from "../src/data/sse.ts";
import { FakeEventSource } from "./fake-server.ts";
import { manualScheduler } from "./helpers.ts";
import { meAs, SOLO_OWNER, world } from "./wave4-world.ts";

beforeEach(() => FakeEventSource.reset());

const ADMIN = meAs("u_avery");
const MAINTAINER = meAs("u_jun");
const REQUESTER = meAs("u_marco");
const OTHER_REQUESTER = meAs("u_priya");
const VIEWER = meAs("u_sam");

const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const eventsOf = (w: ReturnType<typeof world>, runId: string) =>
  w.state.agent?.detail(runId, w.state.me)?.events ?? [];

/* ------------------------------------------------------------------ team policy */

describe("the team policy over HTTP", () => {
  const twice = (): TeamPolicy => ({
    ...DEMO_POLICY,
    spec: {
      floors: {
        gates: [
          { kind: "command", enforcement: "soft_mandatory" },
          { kind: "command", enforcement: "hard_mandatory" },
        ],
      },
    },
  });

  it("everyone reads it; an admin sets it naming the version read", async () => {
    const w = world(ADMIN);
    const got = await w.client.getTeamPolicy();
    expect(got).toMatchObject({ ok: true, value: { version: 3 } });
    const changed = structuredClone(DEMO_POLICY);
    changed.spec.budgets = { monthly: { max_cost_usd: 2500 } };
    const put = await w.client.putTeamPolicy({ policy: changed, expect: 3, reason: "more room" });
    expect(put).toMatchObject({ ok: true, value: { version: 4, setBy: { id: "u_avery" } } });
    const hit = w.server.hits.findLast((h) => h.route === "teamPolicy");
    expect(hit).toMatchObject({ method: "PUT", body: { expect: 3, reason: "more room" } });
    // A viewer reads the same policy
    const v = world(VIEWER, w.state);
    expect(await v.client.getTeamPolicy()).toMatchObject({ ok: true, value: { version: 4 } });
  });

  it("a save on a replaced version is refused stale_policy, with the policy as it stands", async () => {
    const w = world(ADMIN);
    w.state.team?.policy?.simulateSet({ kind: "user", id: "u_jun", displayName: "Jun Kato" });
    const r = await w.client.putTeamPolicy({ policy: DEMO_POLICY, expect: 3 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.stale).toMatchObject({ version: 4, setBy: { id: "u_jun" } });
    expect(r.error).toContain("newer version");
    // Saved again over the version now shown: accepted
    const again = await w.client.putTeamPolicy({ policy: DEMO_POLICY, expect: 4 });
    expect(again).toMatchObject({ ok: true, value: { version: 5 } });
  });

  it("an invalid policy is refused with each problem; an identical one records nothing", async () => {
    const w = world(ADMIN);
    const bad = await w.client.putTeamPolicy({ policy: twice(), expect: 3 });
    expect(bad.ok).toBe(false);
    if (!bad.ok)
      expect(bad.problems).toEqual([
        { pointer: "/spec/floors/gates/1/kind", message: expect.stringContaining("twice") },
      ]);
    const same = await w.client.putTeamPolicy({ policy: DEMO_POLICY, expect: 3 });
    expect(same).toMatchObject({ ok: true, value: { version: 3 } });
  });

  it("a maintainer's save is refused by the server: the policy is the admins'", async () => {
    const w = world(MAINTAINER);
    const r = await w.client.putTeamPolicy({ policy: DEMO_POLICY, expect: 3 });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("admin") });
    expect(w.state.team?.policy?.get().version).toBe(3);
  });

  it("solo mode has none: no request is made", async () => {
    const w = world(SOLO_OWNER);
    expect(await w.client.getTeamPolicy()).toEqual({ ok: false, error: NO_TEAM });
    expect(await w.client.putTeamPolicy({ policy: DEMO_POLICY, expect: 0 })).toEqual({
      ok: false,
      error: NO_TEAM,
    });
    expect(w.server.hits.some((h) => h.route === "teamPolicy")).toBe(false);
  });
});

/* ------------------------------------------------------------------ budgets, previews, findings, ledger */

describe("budgets, previews, findings and the ledger by group over HTTP", () => {
  it("reads the spend windows; a server without the route says so", async () => {
    const w = world(VIEWER);
    const r = await w.client.listBudgets();
    expect(r.ok && r.value.windows.map((x) => `${x.scope.kind}:${x.window}`)).toEqual([
      "workflow:daily",
      "group:daily",
      "group:monthly",
      "factory:monthly",
      "team:monthly",
    ]);
    const solo = world(SOLO_OWNER);
    expect(await solo.client.listBudgets()).toEqual({ ok: false, error: NOT_SERVED });
  });

  it("reads a run's previews, keeping only links a browser opens as pages", async () => {
    const w = world(VIEWER);
    const r = await w.client.listPreviews(SESSION_RUN);
    expect(r.ok && r.value.previews.map((p) => p.url)).toEqual([
      "https://mini-1.example.test:7400/",
    ]);
    // A server sending a script URL: never shown as a link
    const run = w.state.agent?.peek(SESSION_RUN);
    run?.run.previews?.push({
      previewId: "pv:x:1",
      stage: { id: "implement", attempt: 1 },
      port: 3000,
      url: "javascript:alert(1)",
      openedAt: "2026-11-24T15:00:00.000Z",
    });
    const again = await w.client.listPreviews(SESSION_RUN);
    expect(again.ok && again.value.previews).toHaveLength(1);
  });

  it("reads the findings reports and their blobs, whose bytes match their hashes", async () => {
    const w = world(MAINTAINER);
    const r = await w.client.listFindingsReports();
    expect(r.ok && r.value.map((x) => x.report.findings)).toEqual([4]);
    if (r.ok)
      for (const item of r.value)
        expect(validateRef("inbox-item.schema.json#/$defs/FindingsReportInboxItem", item).ok).toBe(
          true,
        );
    for (const hash of [FINDINGS_MARKDOWN_HASH, FINDINGS_JSON_HASH]) {
      const blob = await w.client.getBlob(hash);
      expect(blob.ok).toBe(true);
      if (blob.ok) expect(sha(blob.value.text)).toBe(hash);
    }
  });

  it("asks the ledger for a group, and the answer keeps that group's entries", async () => {
    expect(ledgerQuery(undefined)).toBe("");
    expect(ledgerQuery({ group: ["demo/web", "sre"] })).toBe("?group=demo%2Fweb&group=sre");
    const w = world(VIEWER);
    const all = await w.client.listLedger();
    const sre = await w.client.listLedger({ group: ["sre"] });
    expect(w.server.hits.findLast((h) => h.route === "ledger")?.path).toBe("/api/v0/ledger");
    expect(sre.length).toBeGreaterThan(0);
    expect(sre.length).toBeLessThan(all.length);
    expect(sre.every((e) => e.groups?.includes("sre"))).toBe(true);
  });
});

/* ------------------------------------------------------------------ live guidance */

describe("live guidance: steerers only (ADR-0020 §5)", () => {
  it("the run's requester sends it: `guide` with `live`, recorded once", async () => {
    const w = world(REQUESTER);
    const r = await w.client.act(SESSION_RUN, {
      kind: "guide",
      text: "Keep the old colours behind a flag",
      live: "interrupt",
    });
    expect(r).toEqual({ ok: true, value: undefined });
    expect(w.server.actions.at(-1)?.body).toEqual({
      kind: "guide",
      message: "Keep the old colours behind a flag",
      live: "interrupt",
    });
    const sent = eventsOf(w, SESSION_RUN).filter((e) => e.type === "session.guidance_sent");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      actor: { kind: "user", id: "u_marco" },
      payload: { mode: "interrupt" },
    });
    for (const e of sent) expect(validate("Event", e).ok).toBe(true);
  });

  it("a maintainer may; a viewer and another requester are refused by the server", async () => {
    const guide = {
      kind: "guide" as const,
      text: "Use the tokens file",
      live: "next_turn" as const,
    };
    expect((await world(MAINTAINER).client.act(SESSION_RUN, guide)).ok).toBe(true);
    for (const me of [VIEWER, OTHER_REQUESTER]) {
      // The client offers nothing to these viewers (`narrow`); asked anyway, the server refuses
      const w = world(me);
      const caps = w.client.capabilities;
      expect(caps.actions.has("guide")).toBe(true);
      const r = await w.client.act(SESSION_RUN, guide);
      expect(r.ok).toBe(false);
      expect(eventsOf(w, SESSION_RUN).some((e) => e.type === "session.guidance_sent")).toBe(false);
    }
  });

  it("needs an attempt running now", async () => {
    const w = world(ADMIN);
    const r = await w.client.act(BUDGET_RUN, { kind: "guide", text: "go", live: "interrupt" });
    expect(r).toMatchObject({ ok: false, code: "not_applicable" });
  });
});

/* ------------------------------------------------------------------ start over budget */

describe("Start over budget: the window's owner only (ADR-0019 §6)", () => {
  const over = { kind: "retry" as const, overBudget: { reason: "Release blocker for Monday" } };

  it("an admin starts a run past a group's window, recorded on budget.reserved", async () => {
    const w = world(ADMIN);
    const r = await w.client.act(BUDGET_RUN, over);
    expect(r).toEqual({ ok: true, value: undefined });
    expect(w.server.actions.at(-1)?.body).toEqual(over);
    const reserved = eventsOf(w, BUDGET_RUN).filter((e) => e.type === "budget.reserved");
    expect(reserved).toHaveLength(1);
    expect(reserved[0]).toMatchObject({
      actor: { kind: "user", id: "u_avery" },
      payload: {
        override: {
          scope: { kind: "group", id: "demo/web" },
          window: "monthly",
          reason: over.overBudget.reason,
        },
      },
    });
    for (const e of reserved) expect(validate("Event", e).ok).toBe(true);
    expect(w.state.agent?.detail(BUDGET_RUN, w.state.me)?.run.status).toBe("running");
  });

  it("the run's requester and a maintainer are refused: a group window is the admins'", async () => {
    for (const me of [REQUESTER, MAINTAINER]) {
      const w = world(me);
      const r = await w.client.act(BUDGET_RUN, over);
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining("admin") });
      expect(eventsOf(w, BUDGET_RUN).some((e) => e.type === "budget.reserved")).toBe(false);
    }
  });

  it("a reason under 10 characters is refused; a plain retry blocks again", async () => {
    const w = world(ADMIN);
    const short = await w.client.act(BUDGET_RUN, { kind: "retry", overBudget: { reason: "pls" } });
    expect(short).toMatchObject({ ok: false, code: "reason_required" });
    const plain = await w.client.act(BUDGET_RUN, { kind: "retry" });
    expect(plain.ok).toBe(true);
    expect(w.state.agent?.detail(BUDGET_RUN, w.state.me)?.run.status).toBe("blocked");
  });
});

/* ------------------------------------------------------------------ the live session stream */

const sessionEvent = (seq: number, runId = SESSION_RUN): SessionEvent => ({
  runId,
  stage: { id: "implement", attempt: 1 },
  leaseId: "lease_a22_implement_1",
  seq,
  at: "2026-11-24T15:00:00.000Z",
  event: { type: "message.completed", turn: 1, messageId: `m${seq}`, text: `step ${seq}` },
});

describe("the live session over SSE (runSession)", () => {
  it("opens the run's session route and hands on its events, never another run's", () => {
    const w = world(VIEWER);
    const got: SessionEvent[] = [];
    const states: string[] = [];
    const close = w.client.watchSession(SESSION_RUN, {
      onEvent: (e) => got.push(e),
      onState: (s) => states.push(s),
    });
    const es = FakeEventSource.latest();
    expect(new URL(es.url, "http://x").pathname).toBe("/api/v0/runs/r_a22/session");
    es.open();
    es.onmessage?.({ data: JSON.stringify(sessionEvent(1)), lastEventId: "" });
    es.onmessage?.({ data: JSON.stringify(sessionEvent(2, "r_other")), lastEventId: "" });
    es.onmessage?.({ data: "not json", lastEventId: "" });
    es.onmessage?.({ data: JSON.stringify({ seq: 3 }), lastEventId: "" });
    expect(got.map((e) => e.seq)).toEqual([1]);
    expect(states).toContain("live");
    close();
    expect(es.closed).toBe(true);
  });

  it("stops retrying when the current connection receives end", () => {
    const w = world(VIEWER);
    const states: string[] = [];
    const close = w.client.watchSession(SESSION_RUN, {
      onEvent: () => {},
      onState: (state) => states.push(state),
    });
    const first = FakeEventSource.latest();
    first.dropForGood();
    w.timers.advance(500);
    const current = FakeEventSource.latest();
    current.open();
    first.events.dispatchEvent(new Event("end"));
    expect(current.closed).toBe(false);
    current.events.dispatchEvent(new Event("end"));
    expect(current.closed).toBe(true);
    current.dropForGood();
    w.timers.advance(60_000);
    expect(states.at(-1)).toBe("ended");
    expect(FakeEventSource.instances).toHaveLength(2);
    close();
  });

  it("reconnects with the event streams' backoff after the browser gives up", () => {
    const w = world(VIEWER);
    const states: string[] = [];
    const close = w.client.watchSession(SESSION_RUN, {
      onEvent: () => {},
      onState: (s) => states.push(s),
    });
    const first = FakeEventSource.latest();
    first.open();
    first.dropForGood();
    expect(first.readyState).toBe(CLOSED);
    expect(states.at(-1)).toBe("reconnecting");
    expect(FakeEventSource.instances).toHaveLength(1);
    w.timers.advance(500);
    expect(FakeEventSource.instances).toHaveLength(2);
    FakeEventSource.latest().open();
    expect(states.at(-1)).toBe("live");
    close();
  });
});

/* ------------------------------------------------------------------ the fixture client */

describe("the team demo (fixture client)", () => {
  const demo = (as: string) => {
    const scheduler = manualScheduler();
    const client = createFixtureClient({ team: true, scheduler });
    client.setActingAs(as);
    return { client, scheduler };
  };

  it("plays the running attempt's session: its tail on joining, then live events", () => {
    const { client, scheduler } = demo("u_sam");
    const got: SessionEvent[] = [];
    const close = client.watchSession(SESSION_RUN, { onEvent: (e) => got.push(e) });
    expect(got.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    scheduler.advance(2000);
    expect(got.at(-1)?.seq).toBe(9);
    close();
    scheduler.advance(10_000);
    expect(got.at(-1)?.seq).toBe(9);
  });

  it("delivers a requester's live guidance into the session, reported once", async () => {
    const { client, scheduler } = demo("u_marco");
    const got: SessionEvent[] = [];
    client.watchSession(SESSION_RUN, { onEvent: (e) => got.push(e) });
    const r = await client.act(SESSION_RUN, {
      kind: "guide",
      text: "Use the tokens",
      live: "interrupt",
    });
    expect(r.ok).toBe(true);
    scheduler.advance(1500);
    const texts = got.map((e) => String((e.event as { text?: unknown }).text ?? e.event.type));
    expect(texts.some((t) => t.includes("Taking the guidance: Use the tokens"))).toBe(true);
    const run = await client.getRun(SESSION_RUN);
    const delivered = run?.timeline.filter((t) => t.event === "session.guidance_delivered") ?? [];
    expect(delivered).toHaveLength(1);
    scheduler.advance(60_000);
    const again = await client.getRun(SESSION_RUN);
    expect(again?.timeline.filter((t) => t.event === "session.guidance_delivered")).toHaveLength(1);
  });

  it("refuses a viewer's live guidance and a requester's over-budget start", async () => {
    const viewer = demo("u_sam").client;
    expect(
      (await viewer.act(SESSION_RUN, { kind: "guide", text: "x", live: "interrupt" })).ok,
    ).toBe(false);
    const marco = demo("u_marco").client;
    const r = await marco.act(BUDGET_RUN, {
      kind: "retry",
      overBudget: { reason: "Release blocker" },
    });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("admin") });
    const avery = demo("u_avery").client;
    expect(
      (await avery.act(BUDGET_RUN, { kind: "retry", overBudget: { reason: "Release blocker" } }))
        .ok,
    ).toBe(true);
  });

  it("lets only admins set the policy, and a save on a replaced version is stale", async () => {
    const jun = demo("u_jun").client;
    expect((await jun.putTeamPolicy({ policy: DEMO_POLICY, expect: 3 })).ok).toBe(false);
    const { client } = demo("u_avery");
    client.simulatePolicyEdit();
    const r = await client.putTeamPolicy({ policy: DEMO_POLICY, expect: 3 });
    expect(r.ok === false && r.stale?.version).toBe(4);
  });

  it("serves budgets, findings and the ledger by group; solo mode has none of them", async () => {
    const team = demo("u_jun").client;
    expect((await team.listBudgets()).ok).toBe(true);
    const reports = await team.listFindingsReports();
    expect(reports.ok && reports.value[0]?.mine).toBe(true);
    const sam = demo("u_sam").client;
    const forSam = await sam.listFindingsReports();
    expect(forSam.ok && forSam.value[0]?.mine).toBe(false);
    const all = await team.listLedger();
    const web = await team.listLedger({ group: ["demo/web"] });
    expect(web.length).toBeGreaterThan(0);
    expect(web.length).toBeLessThan(all.length);
    const solo = createFixtureClient({ scheduler: manualScheduler() });
    expect(await solo.getTeamPolicy()).toEqual({ ok: false, error: NO_TEAM });
    expect(await solo.listFindingsReports()).toEqual({ ok: true, value: [] });
    expect((await solo.listLedger()).every((e) => e.groups === undefined)).toBe(true);
  });
});

it("only sends a policy preview PUT after the coordinator advertises dry-run support", async () => {
  const w = world(ADMIN);
  expect(await w.client.previewTeamPolicy?.({ policy: DEMO_POLICY, expect: 3 })).toEqual({
    ok: false,
    error: "This coordinator does not support policy previews",
  });
  expect(w.server.hits.filter((hit) => hit.route === "teamPolicy")).toMatchObject([
    { method: "GET" },
  ]);
  expect(w.state.team?.policy?.get().version).toBe(3);
});

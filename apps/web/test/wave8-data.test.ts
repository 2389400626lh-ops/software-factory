/**
 * What Wave 8 changed in what the server sends, read through the HTTP client against the fake
 * server: the capability list on /health (and the probe kept for a server without it), one
 * transcript per stage attempt from the blob route, plan-review line comments in decisions, the
 * run's limits, and the run states the engine added (stalled, a queued merge, verifying live,
 * rolling back).
 */
import type { HealthResponse, MeResponse } from "@agentrail/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { createDemoBackend } from "../src/data/demo/backend.ts";
import { BLOB_HASH } from "../src/data/demo/blobs.ts";
import { DEMO_LIMITS, OWNER, REQUESTER } from "../src/data/demo/scenarios.ts";
import {
  AGENT_CAPABILITIES,
  capabilitiesFromHealth,
  connectHttpClient,
  createHttpClient,
  V0_CAPABILITIES,
} from "../src/data/http-client.ts";
import { limitRows, limitsLine } from "../src/model/limits.ts";
import { phaseOf, runStateLabel } from "../src/model/phase.ts";
import { attemptTranscripts, parseTranscript } from "../src/model/transcript.ts";
import {
  exampleDetail,
  exampleEvents,
  exampleInbox,
  exampleLedger,
  exampleRuns,
  VERIFY_ID,
  verifyDetail,
  verifyRun,
} from "./contract-fixtures.ts";
import { FakeEventSource, type FakeState, fakeFetch } from "./fake-server.ts";
import { NOW } from "./helpers.ts";

const AVERY: MeResponse = { kind: "user", id: OWNER.id, displayName: "Avery Lin" };

function verifyState(health: Partial<HealthResponse> = {}): FakeState {
  const detail = exampleDetail();
  return {
    health: { ok: true, version: "0.1.0-test", mode: "local", ...health },
    me: AVERY,
    runs: [verifyRun, ...exampleRuns],
    details: new Map([
      [VERIFY_ID, verifyDetail],
      [detail.run.id, detail],
    ]),
    inbox: exampleInbox,
    ledger: exampleLedger,
    events: exampleEvents,
  };
}

const agentState = (health: Partial<HealthResponse> = {}): FakeState => ({
  ...verifyState(health),
  agent: createDemoBackend({ now: () => NOW }),
});

function agentClient(me: MeResponse = AVERY) {
  const s = { ...agentState({ capabilities: ["verify", "agents"] }), me };
  const server = fakeFetch(s);
  let n = 0;
  const c = createHttpClient({
    fetch: server.fetch,
    EventSource: FakeEventSource,
    me,
    capabilities: AGENT_CAPABILITIES,
    newKey: () => `key-${++n}`,
  });
  return { c, server, agent: s.agent as NonNullable<FakeState["agent"]> };
}

/**
 * A verify-only server that answers `200 []` on GET work-items (SYS-10): the old probe takes it
 * for an agent server. Only its /health's capability list tells the truth.
 */
function workItemsAnswerEmpty(fetch: ReturnType<typeof fakeFetch>["fetch"]) {
  return (input: string, init?: RequestInit) =>
    input.endsWith("/api/v0/work-items") && (init?.method ?? "GET") === "GET"
      ? Promise.resolve(
          new Response("[]", { status: 200, headers: { "content-type": "application/json" } }),
        )
      : fetch(input, init);
}

beforeEach(() => FakeEventSource.reset());

describe("capabilities from /health (SYS-10)", () => {
  it("a verify-only server that says so is verify-only, and is never probed", async () => {
    const server = fakeFetch(verifyState({ capabilities: ["verify"] }));
    const r = await connectHttpClient({
      fetch: workItemsAnswerEmpty(server.fetch),
      EventSource: FakeEventSource,
    });
    if (!r.ok) throw new Error(r.error);
    expect(r.client.capabilities).toEqual(V0_CAPABILITIES);
    expect(r.client.capabilities.agents).toBe(false);
    expect([...r.client.capabilities.actions]).toEqual(["rerun_gate"]);
    // /health and /me only: no work-items or workflows probe
    expect(server.hits.map((h) => h.route)).toEqual(["health", "me"]);
  });

  it("an agent server that says so gets everything Milestone 1b has, unprobed", async () => {
    const server = fakeFetch(agentState({ capabilities: ["verify", "agents"] }));
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    if (!r.ok) throw new Error(r.error);
    expect(r.client.capabilities).toEqual(AGENT_CAPABILITIES);
    expect(r.client.capabilities.agents).toBe(true);
    expect(server.hits.map((h) => h.route)).toEqual(["health", "me"]);
  });

  it("a server with neither capability only reads: no action at all", async () => {
    const server = fakeFetch(verifyState({ capabilities: [] }));
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    if (!r.ok) throw new Error(r.error);
    expect(r.client.capabilities.actions.size).toBe(0);
    expect(r.client.capabilities.decide).toBe(false);
    expect(await r.client.act(VERIFY_ID, { kind: "rerun_gate" })).toMatchObject({ ok: false });
  });

  it("without the list, the old probe still decides (a server from before Wave 8)", async () => {
    const verify = fakeFetch(verifyState());
    const v = await connectHttpClient({ fetch: verify.fetch, EventSource: FakeEventSource });
    expect(v.ok && v.client.capabilities).toEqual(V0_CAPABILITIES);
    expect(
      verify.hits
        .slice(2)
        .map((h) => h.route)
        .sort(),
    ).toEqual(["workItems", "workflows"]);
    const agents = fakeFetch(agentState());
    const a = await connectHttpClient({ fetch: agents.fetch, EventSource: FakeEventSource });
    expect(a.ok && a.client.capabilities.agents).toBe(true);
    // The probe's blind spot, which the list closes: an empty work-items list reads as agents
    const blind = fakeFetch(verifyState());
    const b = await connectHttpClient({
      fetch: workItemsAnswerEmpty(blind.fetch),
      EventSource: FakeEventSource,
    });
    expect(b.ok && b.client.capabilities.agents).toBe(true);
  });

  it("reads the list as a pure function", () => {
    const h = (capabilities?: HealthResponse["capabilities"]): HealthResponse => ({
      ok: true,
      version: "1",
      mode: "local",
      ...(capabilities ? { capabilities } : {}),
    });
    expect(capabilitiesFromHealth(h())).toBeUndefined();
    expect(capabilitiesFromHealth(h(["verify"]))).toEqual(V0_CAPABILITIES);
    expect(capabilitiesFromHealth(h(["agents"]))).toEqual(AGENT_CAPABILITIES);
    expect(capabilitiesFromHealth(h(["agents", "verify"]))).toEqual(AGENT_CAPABILITIES);
  });

  it("a /health whose capabilities aren't a list of strings isn't API v0's", async () => {
    const server = fakeFetch(verifyState({ capabilities: "agents" as never }));
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    expect(r.ok).toBe(false);
  });

  it("the signed-in person is the factory's owner over the API", async () => {
    const server = fakeFetch(agentState({ capabilities: ["verify", "agents"] }));
    const r = await connectHttpClient({ fetch: server.fetch, EventSource: FakeEventSource });
    expect(r.ok && r.client.ownerId).toBe(OWNER.id);
  });
});

describe("transcripts, one per stage attempt", () => {
  it("lists each attempt's transcript and fetches each from the blob route", async () => {
    const { c, server } = agentClient();
    const run = await c.getRun("r_a04");
    expect(run?.stageTranscripts).toEqual([
      { stageId: "triage", attempt: 1, hash: BLOB_HASH.transcriptTriage },
      { stageId: "implement", attempt: 1, hash: BLOB_HASH.transcriptCsv },
    ]);
    // The evidence card's link is the older servers' way; it isn't used once the list is there
    expect(run?.transcripts).toBeUndefined();
    for (const t of run?.stageTranscripts ?? []) {
      const blob = await c.getBlob(t.hash);
      if (!blob.ok) throw new Error(blob.error);
      expect(blob.value.mediaType).toBe("application/x-ndjson");
      expect(parseTranscript(blob.value.text).turns.length).toBeGreaterThan(0);
      expect(server.hits.at(-1)).toMatchObject({ route: "blob" });
    }
  });

  it("pairs every stage attempt with its transcript, and says which have none", async () => {
    const { c } = agentClient();
    const run = await c.getRun("r_a04");
    const rows = attemptTranscripts(run?.stageTranscripts ?? [], run?.stageRuns);
    expect(rows.map((r) => `${r.stageId}#${r.attempt}:${r.hash ? "t" : "-"}:${r.state}`)).toEqual([
      "triage#1:t:succeeded",
      "implement#1:t:succeeded",
      // Still running: its transcript is written when it ends
      "implement#2:-:running",
    ]);
  });

  it("a stalled attempt has no transcript, and says why", async () => {
    const { c } = agentClient();
    const run = await c.getRun("r_a10");
    const rows = attemptTranscripts(run?.stageTranscripts ?? [], run?.stageRuns);
    expect(rows.at(-1)).toMatchObject({ stageId: "implement", attempt: 1, stalled: true });
    expect(rows.at(-1)?.hash).toBeUndefined();
  });

  it("keeps a transcript the events don't show an attempt for, after the others", () => {
    const rows = attemptTranscripts(
      [
        { stageId: "plan", attempt: 1, hash: "sha256:b" },
        { stageId: "triage", attempt: 1, hash: "sha256:a" },
        { stageId: "triage", attempt: 1, hash: "sha256:dup" },
      ],
      [{ stageId: "triage", attempt: 1, state: "succeeded" }],
    );
    expect(rows.map((r) => `${r.stageId}:${r.hash}`)).toEqual(["triage:sha256:a", "plan:sha256:b"]);
  });
});

describe("plan-review line comments", () => {
  it("reach each decision of the run's approvals, with the line and the quote", async () => {
    const { c } = agentClient();
    const run = await c.getRun("r_a02");
    const first = run?.approvalViews?.[0];
    expect(first?.decisions[0]).toMatchObject({
      decision: "request_changes",
      comments: [
        { line: 13, quote: "4. Keep retrying until the delivery succeeds." },
        { line: 12, text: "Add jitter so retries don't line up." },
      ],
    });
  });

  it("a request for changes sends them, and the approval reads them back", async () => {
    const { c, server } = agentClient();
    const run = await c.getRun("r_a02");
    const open = run?.approvalViews?.at(-1);
    if (!open) throw new Error("no open approval");
    const comments = [{ line: 3, quote: "## Retries", text: "Name the queue table." }];
    const r = await c.decide({
      runId: "r_a02",
      decision: "request_changes",
      artifactHash: open.bindsTo[0]?.hash ?? "",
      approvalId: open.approvalId,
      bindsTo: open.bindsTo,
      reason: "One more thing about storage.",
      comments,
    });
    expect(r).toEqual({ ok: true, value: undefined });
    expect(server.hits.at(-1)?.body).toMatchObject({ kind: "decide", comments });
    const after = await c.getRun("r_a02");
    expect(after?.approvalViews?.at(-1)?.decisions.at(-1)?.comments).toEqual(comments);
  });
});

describe("limits", () => {
  it("reads the run's budgets and shows spend against them", async () => {
    const { c } = agentClient();
    const blocked = await c.getRun("r_a07");
    expect(blocked?.limits).toEqual(DEMO_LIMITS);
    const rows = limitRows(blocked as NonNullable<typeof blocked>);
    expect(rows.find((r) => r.id === "cost")).toMatchObject({
      text: "$6.02 of $6.00",
      state: "over",
    });
    expect(rows.find((r) => r.id === "retries")).toMatchObject({ text: "0 of 2 used" });
    expect(limitsLine(blocked as NonNullable<typeof blocked>)?.state).toBe("over");
  });

  it("counts gate retries used from the run's events", async () => {
    const { c } = agentClient();
    const run = await c.getRun("r_a14");
    expect(run?.gateRetriesUsed).toBe(2);
    expect(limitRows(run as NonNullable<typeof run>).find((r) => r.id === "retries")).toMatchObject(
      { text: "2 of 2 used", state: "near" },
    );
  });

  it("a run from a server without limits shows none", async () => {
    const { c } = agentClient();
    const verify = await c.getRun(VERIFY_ID);
    expect(verify?.limits).toBeUndefined();
    expect(limitRows(verify as NonNullable<typeof verify>)).toEqual([]);
  });
});

describe("the run states Wave 8 added", () => {
  it("stalled: the attempt whose lease expired, the owner's wait and the server's detail", async () => {
    const { c } = agentClient();
    const run = await c.getRun("r_a10");
    expect(run).toMatchObject({ state: "stalled", statusReason: "lease_expired" });
    expect(run?.waitingOnId).toBe(OWNER.id);
    expect(run?.stageRuns?.at(-1)?.leaseExpiredAt).toBeTypeOf("number");
    const phase = phaseOf(run as NonNullable<typeof run>);
    expect(phase).toMatchObject({ kind: "stalled", s: "waiting" });
    expect(phase?.headline).toMatch(/implement on laptop-avery stopped/);
    expect(phase?.detail).toMatch(/stopped renewing its lease/);
  });

  it("a queued merge: read from the merge effect's result, with its pull request", async () => {
    const { c } = agentClient();
    const run = await c.getRun("r_a11");
    expect(run?.state).toBe("applying");
    expect(run?.mergeQueued).toMatchObject({ number: 1077 });
    expect(runStateLabel(run as NonNullable<typeof run>)).toBe("merge queued");
    expect(phaseOf(run as NonNullable<typeof run>)?.link?.url).toMatch(/pull\/1077$/);
    // The list view knows only from the summary's reason
    const summary = (await c.listRuns()).find((r) => r.id === "r_a11");
    expect(summary && runStateLabel(summary)).toBe("merge queued");
  });

  it("verifying live: the gates watched on the merge commit and when the window closes", async () => {
    const { c } = agentClient();
    const run = await c.getRun("r_a12");
    expect(run?.liveWatch).toMatchObject({ gates: ["post_merge_ci"] });
    expect(run?.liveWatch?.until).toBeGreaterThan(NOW);
    const phase = phaseOf(run as NonNullable<typeof run>);
    expect(phase).toMatchObject({ kind: "verifying_live", until: run?.liveWatch?.until });
    expect(phase?.headline).toMatch(/Watching post_merge_ci on the merge commit/);
  });

  it("rolling back: the server's reason, and the revert pull request to review", async () => {
    const { c } = agentClient();
    const run = await c.getRun("r_a13");
    expect(run).toMatchObject({ state: "rolling_back", statusReason: "verify_live_failed" });
    expect(run?.revert).toMatchObject({ state: "opened" });
    const phase = phaseOf(run as NonNullable<typeof run>);
    expect(phase?.link?.url).toMatch(/pull\/1081$/);
    expect(phase?.detail).toMatch(/post_merge_ci failed after the merge/);
  });

  it("no queued merge once the queue merged it or the run moved on", async () => {
    const { c } = agentClient();
    const merged = await c.getRun("r_a08");
    expect(merged?.mergeQueued).toBeUndefined();
    expect(phaseOf(merged as NonNullable<typeof merged>)).toBeUndefined();
  });
});

describe("the engine's rules the demo server follows", () => {
  it("refuses retry on a gate failure and offers guide, waive and cancel instead", async () => {
    const { c, agent } = agentClient();
    const r = await c.act("r_a14", { kind: "retry" });
    expect(r).toMatchObject({ ok: false, code: "not_applicable" });
    const row = agent.inbox(OWNER).find((i) => i.run.id === "r_a14");
    expect(row?.actions.map((a) => a.id)).toEqual(["guide", "waive", "cancel", "open"]);
    // A budget block still takes a retry
    expect(agent.inbox(OWNER).find((i) => i.run.id === "r_a07")?.actions[0]?.id).toBe("retry");
  });

  it("lets the factory's owner answer a question asked of the requester", async () => {
    const { c } = agentClient();
    const run = await c.getRun("r_a15");
    expect(run?.question?.ownerId).toBe(REQUESTER.id);
    const r = await c.act("r_a15", {
      kind: "answer",
      text: "Keep the account's currency",
      questionId: run?.question?.questionId,
    });
    expect(r).toEqual({ ok: true, value: undefined });
    expect((await c.getRun("r_a15"))?.state).toBe("running");
  });

  it("refuses an answer from someone the engine doesn't let answer", async () => {
    const PRIYA: MeResponse = { kind: "user", id: "u_priya", displayName: "Priya Nair" };
    const { c } = agentClient(PRIYA);
    const run = await c.getRun("r_a15");
    const r = await c.act("r_a15", {
      kind: "answer",
      text: "Follow the locale",
      questionId: run?.question?.questionId,
    });
    expect(r).toMatchObject({ ok: false, code: "not_eligible" });
  });
});

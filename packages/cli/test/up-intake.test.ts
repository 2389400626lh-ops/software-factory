import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type IntakeEventReceivedPayload,
  validateRef,
  type WorkItemCreatedPayload,
} from "@agentrail/contracts";
import { createLinearClient, LINEAR_POLL_CLOCK_ALLOWANCE_MS } from "@agentrail/linear";
import { createRelayApp, memoryRelayStore, registerEndpoint } from "@agentrail/relay";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import {
  type Coordinator,
  createCoordinator,
  type DirectoryView,
  memoryBlobStore,
  simpleApprovalPolicies,
  simpleBudgetPolicy,
  type WorkItemRequest,
  workflowEngine,
} from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import { pagerduty } from "../../intake/test/fixtures/pagerduty.ts";
import { sentry } from "../../intake/test/fixtures/sentry.ts";
import {
  appUserId,
  created,
  graphqlPrompt,
  graphqlSession,
  organizationId,
  page,
  prompted,
  sourceId,
} from "../../linear/test/fixtures/linear.ts";
import type { Serve, ServeOptions } from "../../server/src/serve.ts";
import { compileWith } from "../../workflow/test/fixture.ts";
import { wireIntake } from "../src/up-intake.ts";

const time = Date.parse("2026-11-26T18:00:15Z");
const alertTime = Date.parse("2026-11-25T09:00:00Z");
const workflow = "triage";
const sources = [
  { id: "sentry", type: "sentry.issue_alert", workflow },
  { id: "pagerduty", type: "pagerduty.incident_triggered", workflow },
  { id: sourceId, type: "linear.agent_session_created", workflow },
  { id: sourceId, type: "linear.agent_session_prompted", workflow },
  { id: "slack", type: "slack.command", workflow },
];
const sourceSecrets = ["sentry", "pagerduty", sourceId].map((sourceId) => ({
  sourceId,
  secrets: [`test-token-${sourceId}`],
}));
const directory: Pick<DirectoryView, "resolve" | "roles"> = {
  resolve(identity) {
    if (identity.kind !== "linear") throw Error("Expected Linear identity");
    return { kind: "user", id: identity.user };
  },
  roles: () => ["requester"],
};

function signed(payload: unknown, source: string) {
  const body = ` \n${JSON.stringify(payload, null, 2)}\n`;
  const signature = createHmac("sha256", `test-token-${source}`).update(body).digest("hex");
  const headers =
    source === "pagerduty"
      ? { "x-pagerduty-signature": `v1=${signature}` }
      : { [source === "sentry" ? "sentry-hook-signature" : "linear-signature"]: signature };
  return { method: "POST", body, headers: new Headers(headers as Record<string, string>) };
}

function recorder() {
  const records = new Map<string, IntakeEventReceivedPayload>();
  const work = new Map<string, WorkItemRequest>();
  let rejectRecord = false;
  let rejectSubmission = false;
  const failure = { ok: false, error: { code: "offline", message: "Test outage" } } as const;
  const coordinator: Pick<Coordinator, "recordIntake" | "submitWorkItem"> = {
    async recordIntake(record) {
      if (rejectRecord) return failure;
      expect(validateRef("events.schema.json#/$defs/IntakeEventReceivedPayload", record).ok).toBe(
        true,
      );
      records.set(record.deliveryId, record);
      return { ok: true, value: undefined };
    },
    async submitWorkItem(request) {
      if (rejectSubmission) return failure;
      work.set(request.dedupeKey as string, request);
      return { ok: true, value: { workItemId: "w_test", runId: "r_test", duplicate: false } };
    },
  };
  return {
    coordinator,
    records,
    work,
    failRecord: (fail: boolean) => {
      rejectRecord = fail;
    },
    failSubmission: (fail: boolean) => {
      rejectSubmission = fail;
    },
  };
}

const states: string[] = [];
function stateDir() {
  const dir = mkdtempSync(join(tmpdir(), "sf-p2-34-"));
  states.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of states.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function listener() {
  let fetch: ServeOptions["fetch"];
  const serve: Serve = async (options) => {
    fetch = options.fetch;
    return { hostname: options.hostname, port: options.port, async close() {} };
  };
  return {
    serve,
    send: (source: string, request: RequestInit) =>
      fetch(new Request(`http://localhost/hooks/v1/${source}`, request)),
  };
}

function installation(nodes = () => ({ sessions: [graphqlSession], prompts: [graphqlPrompt] })) {
  const windows: string[] = [];
  const client = createLinearClient({
    token: async () => "test-token-linear-app",
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      const { query, variables } = JSON.parse(String(init?.body));
      const sessions = query.includes("PollSessions");
      if (!sessions) windows.push(variables.since);
      const available = nodes();
      return Response.json({
        data: {
          viewer: { id: appUserId, app: true },
          organization: { id: organizationId },
          ...(sessions
            ? { agentSessions: page(available.sessions) }
            : { agentActivities: page(available.prompts) }),
        },
      });
    }) as typeof fetch,
  });
  return { options: { sourceId, organizationId, appUserId, client }, windows };
}

describe("factory push intake", () => {
  it("admits signed Sentry, PagerDuty and both Linear events through the dedicated listener", async () => {
    let clock = alertTime;
    const serve = process.versions.bun
      ? (await import("@agentrail/server/serve-bun")).serveBun
      : serveNode;
    const { options: linear } = installation();
    const state = stateDir();
    const wiring = wireIntake({
      stateDir: state,
      sources,
      sourceSecrets,
      linear,
      hooks: { serve, port: 0 },
      now: () => clock,
    });
    expect(wiring.effectors.map(({ name, guarantee }) => [name, guarantee])).toEqual([
      ["linear.comment", "lookup"],
      ["linear.agent_activity", "lookup"],
    ]);
    const factory = await compileWith([
      {
        file: "triage.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "WorkflowTemplate",
          metadata: { name: workflow, version: 1 },
          spec: { stages: [{ id: "note", kind: "effect", effector: "linear.comment" }] },
        },
      },
    ]);
    const { open } = process.versions.bun
      ? await import("@agentrail/store/sqlite-bun")
      : await import("@agentrail/store/sqlite-node");
    const store = await openSqlite(open, join(state, "engine.sqlite"));
    const owner = { kind: "user", id: "owner" } as const;
    const engine = workflowEngine({
      store,
      node: "test",
      clock: () => clock,
      blobs: memoryBlobStore(),
      approvals: simpleApprovalPolicies(),
      budget: simpleBudgetPolicy(),
      effectors: wiring.effectors,
      identity: { owner, agent: { kind: "bot", id: "test" }, overrideActors: [owner] },
    });
    const coordinator = createCoordinator({
      engine,
      factory,
      estimator: {
        estimate() {
          throw Error("Unexpected estimate");
        },
      },
    });
    const runtime = await wiring.start({ coordinator, directory: () => directory });
    const send = (source: string, request: RequestInit) =>
      fetch(`http://127.0.0.1:${runtime.hooks?.port}/hooks/v1/${source}`, request);
    try {
      expect((await send("sentry", signed(sentry, "sentry"))).status).toBe(200);
      expect((await send("pagerduty", signed(pagerduty, "pagerduty"))).status).toBe(200);
      expect((await send("slack", signed(sentry, "sentry"))).status).toBe(404);
      expect((await send("sentry", signed(sentry, "pagerduty"))).status).toBe(401);
      clock = time;
      expect((await send(sourceId, signed(created, sourceId))).status).toBe(200);
      expect((await send(sourceId, signed(prompted, sourceId))).status).toBe(200);
      clock += 100_000;
      // A completed signed retry reuses its saved admission, even beyond the freshness window.
      expect((await send(sourceId, signed(created, sourceId))).status).toBe(200);
      const history = await store.transaction((tx) => tx.history());
      const items = history
        .filter((event) => event.type === "work_item.created")
        .map((event) => (event.payload as WorkItemCreatedPayload).workItem);
      expect(items.map(({ source }) => source.type)).toEqual(
        sources.slice(0, 4).map(({ type }) => type),
      );
      expect(items.slice(2).map(({ source }) => source.externalId)).toEqual([
        graphqlSession.id,
        graphqlSession.id,
      ]);
      const records = history
        .filter((event) => event.type === "intake.event_received")
        .map((event) => event.payload as IntakeEventReceivedPayload);
      expect(records.map(({ reason }) => reason)).toEqual([
        "source_matched",
        "source_matched",
        "source_matched",
        "source_matched",
      ]);
    } finally {
      await runtime.close();
      await store.close();
    }
  });

  it("answers 401 for 1,000 unauthenticated deliveries without touching the log", async () => {
    const { serve, send } = listener();
    const db = recorder();
    const warnings: string[] = [];
    const runtime = await wireIntake({
      stateDir: stateDir(),
      sources: sources.slice(0, 1),
      sourceSecrets: sourceSecrets.slice(0, 1),
      hooks: { serve, port: 0 },
      now: () => time,
      onWarning: (message) => warnings.push(message),
    }).start({ coordinator: db.coordinator, directory: () => directory });
    try {
      for (let i = 0; i < 1_000; i++) {
        const response = await send("sentry", {
          method: "POST",
          body: JSON.stringify({ fixture: i }),
          ...(i % 2 === 0 && { headers: { "sentry-hook-signature": "0".repeat(64) } }),
        });
        expect(response.status).toBe(401);
      }
      expect(db.records.size).toBe(0);
      expect(db.work.size).toBe(0);
      await runtime.poll();
      await runtime.poll();
      expect(warnings).toEqual(["Intake source sentry: 1000 unauthenticated deliveries refused"]);
      expect(runtime.diagnostics()).toEqual([
        { sourceId: "sentry", unauthenticatedRefusals: 1_000 },
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("answers 401 during a store outage and still records signed refusals", async () => {
    const { serve, send } = listener();
    const db = recorder();
    let directoryReads = 0;
    const runtime = await wireIntake({
      stateDir: stateDir(),
      sources: sources.slice(0, 1),
      sourceSecrets: sourceSecrets.slice(0, 1),
      hooks: { serve, port: 0 },
      now: () => time,
    }).start({
      coordinator: db.coordinator,
      directory: () => {
        directoryReads++;
        return directory;
      },
    });
    try {
      const invalid = signed(sentry, "sentry");
      invalid.headers.set("sentry-hook-signature", "0".repeat(64));
      db.failRecord(true);
      const rejected = await send("sentry", invalid);
      expect(rejected.status).toBe(401);
      expect(await rejected.text()).toBe("");
      expect((await send("sentry", signed(sentry, "sentry"))).status).toBe(503);
      db.failRecord(false);
      expect((await send("sentry", signed(sentry, "sentry"))).status).toBe(400);
      expect((await send("sentry", signed({}, "sentry"))).status).toBe(400);
      const malformed = { action: "triggered", data: { event: { event_id: "test-event" } } };
      expect((await send("sentry", signed(malformed, "sentry"))).status).toBe(400);
      expect([...db.records.values()].map(({ outcome, reason }) => [outcome, reason])).toEqual([
        ["rejected", "stale"],
        ["rejected", "unsupported"],
        ["rejected", "malformed"],
      ]);
      expect(db.work.size).toBe(0);
      expect(directoryReads).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it("admits a session created between polls when Linear's clock is two minutes behind", async () => {
    const db = recorder();
    let clock = time;
    const { options } = installation(() => ({
      sessions:
        clock === time
          ? []
          : [{ ...graphqlSession, createdAt: new Date(time + 1_000 - 120_000).toISOString() }],
      prompts: [],
    }));
    const runtime = await wireIntake({
      stateDir: stateDir(),
      sources: sources.slice(2, 4),
      linear: { ...options, poll: true },
      now: () => clock,
    }).start({ coordinator: db.coordinator, directory: () => directory });
    try {
      await runtime.poll();
      expect(db.work.size).toBe(0);
      clock += 2_000;
      await runtime.poll();
      expect(db.work.size).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it("replays pending Linear admission at startup and resumes the saved poll window", async () => {
    const db = recorder();
    const { options, windows } = installation();
    const { serve, send } = listener();
    let clock = time;
    const wiring = () =>
      wireIntake({
        stateDir: state,
        sources: sources.slice(2, 4),
        sourceSecrets: sourceSecrets.slice(2),
        linear: { ...options, poll: true },
        hooks: { serve, port: 0 },
        now: () => clock,
      });
    const state = stateDir();
    const deps = { coordinator: db.coordinator, directory: () => directory };
    let runtime = await wiring().start(deps);
    try {
      db.failSubmission(true);
      expect((await send(sourceId, signed(created, sourceId))).status).toBe(503);
      await runtime.close();
      db.failSubmission(false);
      clock += 100_000;
      runtime = await wiring().start(deps);
      expect(db.work.size).toBe(1);
      db.failSubmission(true);
      await runtime.poll();
      expect(db.work.size).toBe(1);
      db.failSubmission(false);
      ++clock;
      await runtime.poll();
      expect(db.work.size).toBe(2);
      await runtime.close();
      clock += 300_000;
      runtime = await wiring().start(deps);
      await runtime.poll();
      expect(windows).toEqual([
        new Date(time + 100_000 - 300_000 - LINEAR_POLL_CLOCK_ALLOWANCE_MS).toISOString(),
        new Date(time + 100_001 - 300_000 - LINEAR_POLL_CLOCK_ALLOWANCE_MS).toISOString(),
        new Date(Date.parse(graphqlPrompt.createdAt) - 300_000).toISOString(),
      ]);
      expect(db.work.size).toBe(2);
    } finally {
      await runtime.close();
    }
  });

  it("keeps relay deliveries until their intake and any earlier losses commit", async () => {
    const sourceId = "pagerduty";
    const db = recorder();
    const store = memoryRelayStore();
    const origin = "https://relay.example.invalid";
    const accountToken = "test-token-relay-account";
    let clock = alertTime - 8 * 86400000;
    const now = () => clock;
    const { app } = createRelayApp({ store, accountToken, publicOrigin: origin, now });
    let failAck = true;
    const acks: number[] = [];
    const connection = {
      origin,
      now,
      fetch: async (request: Request) => {
        if (request.url.endsWith("/ack")) {
          const { through } = (await request.clone().json()) as { through: number };
          acks.push(through);
          if (through === 2 && failAck) return new Response(null, { status: 503 });
        }
        return app.fetch(request);
      },
    };
    const { endpoint, url } = await registerEndpoint(connection, sourceId, accountToken);
    for (let i = 0; i < 2; i++) {
      expect((await app.fetch(new Request(url, signed(pagerduty, sourceId)))).status).toBe(200);
      clock = alertTime;
    }
    const state = stateDir();
    const wiring = () =>
      wireIntake({
        stateDir: state,
        sources: sources.slice(1, 2),
        sourceSecrets: sourceSecrets.slice(1, 2),
        relays: [{ connection, endpoint }],
        now,
      });
    const deps = { coordinator: db.coordinator, directory: () => directory };
    let runtime = await wiring().start(deps);
    try {
      db.failRecord(true);
      await runtime.poll();
      expect(acks).toEqual([]);
      expect(db.work.size).toBe(0);
      db.failRecord(false);
      db.failSubmission(true);
      await runtime.poll();
      expect(acks).toEqual([]);
      expect(store.pull(endpoint.endpointId, 0, now()).deliveries.map(({ seq }) => seq)).toEqual([
        2,
      ]);
      db.failSubmission(false);
      await runtime.poll();
      expect(acks).toEqual([1, 2]);
      expect([...db.records.keys()][0]).toBe("pagerduty:relay-lost:1-1");
      expect(db.work.size).toBe(1);
      await runtime.close();
      failAck = false;
      runtime = await wiring().start(deps);
      await runtime.poll();
      expect(acks).toEqual([1, 2, 2]);
      expect(store.pull(endpoint.endpointId, 0, now()).deliveries).toEqual([]);
      expect(db.records.size).toBe(2);

      const refused = new Request(url, { method: "POST", body: '{"fixture":"unsigned"}' });
      expect((await app.fetch(refused)).status).toBe(200);
      db.failRecord(true);
      await runtime.poll();
      expect(acks).toEqual([1, 2, 2, 3]);
      expect(store.pull(endpoint.endpointId, 0, now()).deliveries).toEqual([]);
      expect(runtime.diagnostics()).toEqual([{ sourceId, unauthenticatedRefusals: 1 }]);
    } finally {
      await runtime.close();
    }
  });
});

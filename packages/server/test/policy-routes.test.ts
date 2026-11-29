// Synthetic route fixtures following ADR-0019 §2 and ADR-0020 §5.
import {
  API_ROUTES,
  type FindingsReportInboxItem,
  TEAM_API_ROUTES as routes,
  type SessionEvent,
} from "@agentrail/contracts";
import { expect, it } from "vitest";
import { PolicyError } from "../../directory/src/policy.ts";
import { memorySource, type PolicyRoutesOptions, toEvents } from "../src/index.ts";
import { policyRoutePermissions } from "../src/policy-routes.ts";
import { sessionFromRing } from "../src/session-ring.ts";
import { demoEvents, NOW } from "./helpers.ts";
import { soloApp, teamApp, teamDirectory } from "./team-app.ts";

const runId = "r_demo913";
const sample: SessionEvent = {
  runId,
  stage: { id: "edit", attempt: 1 },
  leaseId: "lease",
  seq: 1,
  at: new Date(NOW).toISOString(),
  event: { type: "message", text: "a\nb" },
};
const work = { runId, workflow: "build", groups: ["app"], usd: 0.7, at: NOW };
const policy = { apiVersion: "factory/v1beta1", kind: "TeamPolicy", spec: {} } as const;
const wave4: PolicyRoutesOptions = {
  policy: {
    read: async () => ({ version: 0 }),
    set: async (put, actor, proof) => {
      expect(proof.kind).toBe("owner_socket");
      if (put.expect !== 0) throw new PolicyError("stale_policy", { current: { version: 0 } });
      if (!put.policy.spec)
        throw new PolicyError("invalid_policy", {
          problems: [{ pointer: "/spec", message: "required" }],
        });
      return { version: 1, policy: put.policy, setBy: actor };
    },
  },
  budgets: async () => ({
    repositories: [
      {
        repo: "other/repo",
        budgets: {
          daily: { max_cost_usd: 2 },
          workflows: { build: { daily: { max_cost_usd: 1 } } },
        },
      },
    ],
    groups: [{ id: "app", budgets: { daily: { maxCostUsd: 1 } } }],
    team: { monthly: { max_cost_usd: 10 } },
    book: {
      spend: () => [{ ...work, id: "delta", usd: 0.2 }],
      reservations: () => [{ ...work, spentUsd: 0.2 }],
    },
  }),
  session: () =>
    new ReadableStream({
      start(c) {
        c.enqueue(sample);
        c.close();
      },
    }),
  now: () => NOW,
};
it("enforces the directory permission for each route, including a deactivated viewer", async () => {
  const h = await teamApp({ wave4 });
  for (const [method, route, action] of policyRoutePermissions) {
    const path = route.replace(":id", runId),
      init = method === "PUT" ? { method, body: { policy, expect: 0 } } : { method };
    h.directory(teamDirectory());
    expect((await h.peer(path, init)).status).toBe(action === "read" ? 200 : 403);
    if (method === "PUT") expect((await h.owner(path, init)).status).toBe(200);
    const inactive = teamDirectory();
    for (const u of inactive.users) u.status = "deactivated";
    h.directory(inactive);
    expect((await h.peer(path, init)).status).toBe(401);
  }
  h.close();
});
it("reports a stale head and invalid policy, and hides the policy in solo mode", async () => {
  const h = await teamApp({ wave4 });
  expect(await (await h.owner(routes.teamPolicy)).json()).toEqual({ version: 0 });
  for (const [expectVersion, doc, status, code] of [
    [3, policy, 409, "stale_policy"],
    [0, {}, 422, "invalid_policy"],
  ] as const) {
    const r = await h.owner(routes.teamPolicy, {
      method: "PUT",
      body: { expect: expectVersion, policy: doc },
    });
    expect(r.status).toBe(status);
    expect(await r.json()).toMatchObject({ code });
  }
  expect((await soloApp({ wave4 })(routes.teamPolicy)).status).toBe(404);
  h.close();
});
it("reads current spend and holds, streams the ring without resume, and limits reports to the newest twelve", async () => {
  const source = memorySource(demoEvents());
  source.append(
    toEvents(
      Array.from({ length: 14 }, (_, n) => ({
        type: "findings.reported",
        typeVersion: 1,
        stream: "findings",
        actor: { kind: "system", component: "scheduler" },
        at: NOW + n,
        payload: {
          reportId: String(n),
          window: { from: sample.at, to: sample.at },
          markdown: `sha256:${"a".repeat(64)}`,
          json: `sha256:${"b".repeat(64)}`,
          findings: n,
        },
      })),
      "reports",
    ),
  );
  const h = await teamApp({ wave4, source });
  // In the order admission checks them (P2-49): workflow, groups, factory, team.
  expect(await (await h.peer(routes.budgets)).json()).toMatchObject({
    windows: [
      { scope: { kind: "workflow", name: "build" }, spentUsd: 0, reservedUsd: 0, holders: 0 },
      { scope: { kind: "group", id: "app" }, spentUsd: 0.2, reservedUsd: 0.5, holders: 1 },
      { scope: { kind: "factory" }, spentUsd: 0, reservedUsd: 0, holders: 0 },
      { scope: { kind: "team" }, window: "monthly", spentUsd: 0.2, reservedUsd: 0.5, holders: 1 },
    ],
  });
  const r = await h.peer(routes.runSession.replace(":id", runId), {
    headers: { "last-event-id": "obsolete" },
  });
  expect(await r.text()).toBe(`data: ${JSON.stringify(sample)}\n\nevent: end\ndata: {}\n\n`);
  const reports = (await (
    await h.peer(routes.findingsReports)
  ).json()) as FindingsReportInboxItem[];
  expect(reports).toHaveLength(12);
  expect(reports[0]).toMatchObject({
    id: "13",
    mine: false,
    why: "13 findings in the week to 24 November",
    actions: [{ id: "open", label: "Read the report", primary: true }],
  });
  h.close();
});
it("projects preview lifetimes and serves only referenced report blobs; matches any ledger group", async () => {
  const source = memorySource(demoEvents());
  const preview = {
    runId,
    previewId: "pv:demo:3000",
    stage: sample.stage,
    leaseId: "lease",
    port: 3000,
    url: "http://localhost:7400/",
    node: "demo",
  };
  const markdown = `sha256:${"a".repeat(64)}`,
    json = `sha256:${"b".repeat(64)}`;
  const fact = {
    actor: { kind: "system", component: "test" } as const,
    typeVersion: 1,
    stream: `run:${runId}`,
  };
  source.append(
    toEvents(
      [
        { ...fact, type: "preview.opened", payload: preview },
        {
          ...fact,
          type: "findings.reported",
          stream: "findings",
          payload: {
            reportId: "report",
            window: { from: sample.at, to: sample.at },
            markdown,
            json,
            findings: 1,
          },
        },
      ],
      "wave4",
    ),
  );
  const [entry] = await source.ledger();
  if (!entry) throw Error("missing demo entry");
  const h = await teamApp({
    source: { ...source, ledger: async () => [{ ...entry, groups: ["app"] }, entry] },
    wave4,
    blobs: {
      get: async () => ({ hash: markdown, content: new Uint8Array([65]), mediaType: "text/plain" }),
    },
  });
  const path = routes.runPreviews.replace(":id", runId);
  expect(await (await h.peer(path)).json()).toMatchObject({
    previews: [{ previewId: preview.previewId }],
  });
  source.append(
    toEvents(
      [
        {
          ...fact,
          type: "preview.closed",
          payload: {
            runId,
            stage: sample.stage,
            previewId: preview.previewId,
            reason: "attempt_ended",
          },
        },
      ],
      "close",
    ),
  );
  expect(await (await h.peer(path)).json()).toEqual({ previews: [] });
  for (const hash of [markdown, json])
    expect(await (await h.peer(API_ROUTES.blob.replace(":hash", hash))).text()).toBe("A");
  expect((await h.peer(API_ROUTES.blob.replace(":hash", `sha256:${"c".repeat(64)}`))).status).toBe(
    404,
  );
  expect(await (await h.peer(`${API_ROUTES.ledger}?group=other&group=app`)).json()).toEqual([
    { ...entry, groups: ["app"] },
  ]);
  h.close();
});

it("closes an open live session before sending a frame after the viewer loses read access", async () => {
  let publish: ((event: SessionEvent) => void) | undefined;
  const h = await teamApp({
    wave4: {
      session: () =>
        new ReadableStream({
          start(controller) {
            publish = (event) => controller.enqueue(event);
          },
        }),
    },
  });
  const response = await h.peer(routes.runSession.replace(":id", runId));
  const reader = response.body?.getReader();
  if (!reader || !publish) throw Error("missing live stream");
  try {
    publish(sample);
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"seq":1');
    const directory = teamDirectory();
    for (const member of directory.users) member.status = "deactivated";
    h.directory(directory);
    publish({ ...sample, seq: 2 });
    expect((await reader.read()).done).toBe(true);
  } finally {
    await reader.cancel();
    h.close();
  }
});

it("withholds the terminal frame when read access expires before the last lease ends", async () => {
  let finish = () => {};
  const h = await teamApp({
    wave4: {
      session: () =>
        new ReadableStream({
          start(c) {
            finish = () => c.close();
          },
        }),
    },
  });
  try {
    const response = await h.peer(routes.runSession.replace(":id", runId));
    const directory = teamDirectory();
    for (const member of directory.users) member.status = "deactivated";
    h.directory(directory);
    finish();
    expect(await response.text()).toBe("");
  } finally {
    h.close();
  }
});

it("subscribes to the current lease, sends its retained tail before live events and detaches on lease end", async () => {
  let push: ((event: SessionEvent) => void) | undefined;
  let end: (() => void) | undefined;
  let closed = 0;
  const stream = sessionFromRing(
    {
      subscribe(lease, event, done) {
        expect(lease).toBe(sample.leaseId);
        push = event;
        end = done;
        return {
          tail: [sample],
          close: () => {
            closed++;
          },
        };
      },
    },
    { leases: (id) => (id === runId ? [sample.leaseId] : []) },
  );
  const signal = new AbortController().signal;
  const active = stream(runId, signal);
  if (!active) throw Error("missing live lease");
  const reader = active.getReader();
  push?.({ ...sample, seq: 2 });
  end?.();
  expect(closed).toBe(1);
  expect((await reader.read()).value?.seq).toBe(1);
  expect((await reader.read()).value?.seq).toBe(2);
  expect((await reader.read()).done).toBe(true);
  expect(stream("r_other", signal)).toBeUndefined();
  await stream(runId, signal)?.cancel();
  expect(closed).toBe(2);
});

for (const scenario of [
  { name: "event count", total: 1100, retained: 1000, text: "short" },
  { name: "UTF-8 bytes", total: 20, retained: 15, text: "é".repeat(512 * 1024) },
]) {
  it(`drops the oldest unread session events over the ${scenario.name} limit`, async () => {
    let publish = (_event: SessionEvent) => {};
    let finish = () => {};
    const session = sessionFromRing(
      {
        subscribe(_id, event, end) {
          publish = event;
          finish = end;
          return { tail: [sample], close() {} };
        },
      },
      { leases: () => [sample.leaseId] },
    );
    const reader = session(runId, new AbortController().signal)?.getReader();
    if (!reader) throw Error("missing session");
    expect((await reader.read()).value?.seq).toBe(1);
    for (let seq = 2; seq <= scenario.total + 1; seq++) {
      publish({ ...sample, seq, event: { type: "message", text: scenario.text } });
    }
    finish();
    for (let seq = scenario.total + 2 - scenario.retained; seq <= scenario.total + 1; seq++) {
      expect((await reader.read()).value?.seq).toBe(seq);
    }
    expect((await reader.read()).done).toBe(true);
  });
}

it("streams every live lease of a fanout, and stays open until the last one ends", async () => {
  const subscribers = new Map<string, { event: (e: SessionEvent) => void; end: () => void }>();
  const closed: string[] = [];
  const at = (s: number) => new Date(NOW + s * 1000).toISOString();
  const tails: Record<string, SessionEvent[]> = {
    l_a: [
      { ...sample, leaseId: "l_a", stage: { id: "implement", attempt: 1, branch: "a" }, at: at(2) },
    ],
    l_b: [
      { ...sample, leaseId: "l_b", stage: { id: "implement", attempt: 1, branch: "b" }, at: at(1) },
    ],
  };
  const session = sessionFromRing(
    {
      subscribe(lease, event, end) {
        subscribers.set(lease, { event, end });
        return { tail: tails[lease] ?? [], close: () => closed.push(lease) };
      },
    },
    { leases: (id) => (id === runId ? ["l_a", "l_b"] : []) },
  );
  const reader = session(runId, new AbortController().signal)?.getReader();
  if (!reader) throw Error("missing session");
  // The tails, oldest first across the branches.
  expect((await reader.read()).value?.leaseId).toBe("l_b");
  expect((await reader.read()).value?.leaseId).toBe("l_a");
  subscribers.get("l_b")?.end();
  expect(closed).toEqual(["l_b"]);
  subscribers.get("l_a")?.event({ ...sample, leaseId: "l_a", seq: 2 });
  expect((await reader.read()).value).toMatchObject({ leaseId: "l_a", seq: 2 });
  subscribers.get("l_a")?.end();
  expect((await reader.read()).done).toBe(true);
  expect(closed.sort()).toEqual(["l_a", "l_b"]);
});

it("sends only the terminal frame when the run has no live lease", async () => {
  const h = await teamApp({ wave4: { session: () => undefined } });
  try {
    const res = await h.peer(routes.runSession.replace(":id", runId));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(await res.text()).toBe("event: end\ndata: {}\n\n");
  } finally {
    h.close();
  }
});

it("a live lease survives shutdown without a terminal frame on either the open stream or a reconnect", async () => {
  const session = sessionFromRing(
    { subscribe: () => ({ tail: [sample], close() {} }) },
    { leases: () => [sample.leaseId] },
  );
  const h = await teamApp({ wave4: { session } });
  const path = routes.runSession.replace(":id", runId);
  try {
    const open = await h.peer(path);
    const reader = open.body?.getReader();
    if (!reader) throw Error("missing session stream");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(
      `data: ${JSON.stringify(sample)}\n\n`,
    );
    h.close();
    await expect(reader.read()).rejects.toThrow();
    const reconnect = await h.peer(path);
    expect(reconnect.status).toBe(503);
    expect(await reconnect.text()).not.toContain("event: end");
  } finally {
    h.close();
  }
});

it("sends an SSE comment every 15 seconds and clears the timer on disconnect", async () => {
  let tick: (() => void) | undefined;
  let stopped = false;
  const h = await teamApp({
    wave4: {
      session: () => new ReadableStream(),
      heartbeat(callback, ms) {
        expect(ms).toBe(15_000);
        tick = callback;
        return () => {
          stopped = true;
        };
      },
    },
  });
  try {
    const response = await h.peer(routes.runSession.replace(":id", runId));
    const reader = response.body?.getReader();
    if (!reader || !tick) throw Error("missing heartbeat");
    for (let i = 0; i < 2; i++) {
      tick();
      expect(new TextDecoder().decode((await reader.read()).value)).toMatch(/^:.*\n\n$/);
    }
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stopped).toBe(true);
  } finally {
    h.close();
  }
});

it("clears the heartbeat at shutdown even when a pending write is backpressured", async () => {
  let stopped = false;
  const h = await teamApp({
    wave4: {
      session: () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(sample);
            controller.enqueue(sample);
          },
        }),
      heartbeat: () => () => {
        stopped = true;
      },
    },
  });
  const response = await h.peer(routes.runSession.replace(":id", runId));
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stopped).toBe(true);
    await expect(response.text()).rejects.toThrow();
  } finally {
    h.close();
  }
});

it("advertises and previews candidate policy without calling set", async () => {
  const h = await teamApp({
    wave4: {
      policy: {
        read: async () => ({ version: 0 }),
        set: async () => {
          throw Error("preview called set");
        },
      },
      policyImpact: async (candidate) => {
        expect(candidate.policy).toEqual(policy);
        return [{ repo: "org/repo", workflow: "build@1", status: "ok" }];
      },
    },
  });
  try {
    expect((await h.owner(routes.teamPolicy)).headers.get("x-factory-dry-run")).toBe("1");
    const init = { method: "PUT", body: { expect: 0, policy } };
    const path = `${routes.teamPolicy}?dryRun=true`;
    expect((await h.peer(path, init)).status).toBe(403);
    h.role("admin");
    const result = await h.peer(path, init);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({
      dryRun: true,
      impacts: [{ repo: "org/repo", workflow: "build@1", status: "ok" }],
      summary: { ok: 1, raised: 0, refused: 0 },
    });
    expect(await (await h.owner(routes.teamPolicy)).json()).toEqual({ version: 0 });
    expect((await h.owner(path, { ...init, body: { expect: 1, policy } })).status).toBe(409);
    expect((await h.owner(path, { ...init, body: { expect: 0, policy: {} } })).status).toBe(422);
  } finally {
    h.close();
  }
});

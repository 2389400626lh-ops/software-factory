import { createHash } from "node:crypto";
import {
  API_ROUTES,
  type ApprovalView,
  type RunDetailResponse,
  validate,
} from "@agentrail/contracts";
import { expect, it } from "vitest";
import { demoAgent } from "../src/demo-agent.ts";
import { DEMO_HIGH_RISK_RUN, DEMO_MERGED_RUN, DEMO_MINE_RUN } from "../src/demo-agent-runs.ts";
import { memorySource, staticPolicies, toEvents } from "../src/index.ts";
import { demoApp, NOW, OWNER } from "./helpers.ts";

it("reads a run's pinned policy on the first request even when the blob read is pending", async () => {
  const runId = "r_demoagent";
  const { seed, live } = demoAgent(NOW, OWNER);
  const content = new TextEncoder().encode(
    JSON.stringify({
      approvals: {
        review: { require: { reason: true }, decisions: ["approve"], channels: ["github_review"] },
      },
    }),
  );
  const digest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
  const events = toEvents([...seed, ...live.map((f) => ({ ...f, at: NOW }))]).map((f) =>
    f.type === "run.created" ? { ...f, payload: { ...f.payload, configDigest: digest } } : f,
  );
  const source = memorySource(events, { now: () => NOW });
  const pending = Promise.withResolvers<{ content: Uint8Array; mediaType: string }>();
  const read = Promise.withResolvers<void>();
  const { request } = demoApp({
    source,
    blobs: {
      get: async (hash) => {
        if (hash !== digest) return null;
        read.resolve();
        return pending.promise;
      },
    },
  });
  const response = request(API_ROUTES.run.replace(":id", runId));
  await read.promise;
  // Let the request enter the route while the configuration is still loading.
  await new Promise((resolve) => setTimeout(resolve, 0));
  pending.resolve({ content, mediaType: "application/json" });
  const body = (await (await response).json()) as RunDetailResponse;
  expect(body.approvals?.at(-1)).toMatchObject({
    rules: { reason: true, decisions: ["approve"], channels: ["github_review"] },
    viewer: { canDecide: false, refusal: "invalid_decision" },
  });
});

it("blocks approving out of order while leaving an offered rejection available", async () => {
  const { seed, live } = demoAgent(NOW, OWNER);
  const digest = `sha256:${"d".repeat(64)}`;
  const events = toEvents([...seed, ...live.map((f) => ({ ...f, at: NOW }))]).map((event) => {
    if (event.type === "run.created")
      return { ...event, payload: { ...event.payload, configDigest: digest } };
    if (event.type !== "approval.requested" || event.payload.policy !== "review") return event;
    return {
      ...event,
      payload: {
        ...event.payload,
        quorum: [
          { group: "first", required: 1, eligible: [{ kind: "user" as const, id: "first" }] },
          { group: "second", required: 1, eligible: [OWNER] },
        ],
      },
    };
  });
  const source = memorySource(events, {
    now: () => NOW,
    policies: staticPolicies({
      [digest]: { review: { order: "sequential", decisions: ["approve", "reject"] } },
    }),
  });
  const row = (await source.inbox(OWNER)).find((item) => item.kind === "approval");
  expect(row?.actions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "approve",
        disabledReason: "An earlier approval group decides first",
      }),
      { id: "reject", label: "Reject" },
    ]),
  );
});

it("shows the high-risk review, withdrawal and escalation in the server demo", async () => {
  const { request, source } = demoApp();
  const open = (approvals: ApprovalView[] | undefined) =>
    approvals?.find((a) => a.status === "open");
  const high = (await (
    await request(API_ROUTES.run.replace(":id", DEMO_HIGH_RISK_RUN))
  ).json()) as RunDetailResponse;
  expect(open(high.approvals)).toMatchObject({
    rules: { reason: true, channels: ["web"] },
    quorum: [{ required: 2 }],
  });
  expect(high.run.stages).toContainEqual({ id: "mark_ready", kind: "effect", state: "pending" });

  const mine = await source.getRun(DEMO_MINE_RUN, OWNER);
  expect(open(mine?.approvals)?.viewer).toMatchObject({ canDecide: false, canWithdraw: true });
  const lead = { kind: "user" as const, id: "DEMOLEAD" };
  const asLead = open((await source.getRun(DEMO_MINE_RUN, lead))?.approvals);
  expect(asLead?.quorum[0]?.eligible.map((p) => p.id)).toEqual(["demoreviewer", "demolead"]);
  expect(asLead?.viewer).toEqual({ canDecide: true });
  expect((await source.inbox(OWNER)).find((item) => item.run.id === DEMO_MINE_RUN)?.mine).toBe(
    true,
  );

  const merged = await source.getRun(DEMO_MERGED_RUN);
  expect(merged?.run.stages.map((s) => s.id).slice(-3)).toEqual(["review", "mark_ready", "merge"]);
  expect(validate("RunSummary", merged?.run).ok).toBe(true);
});

it("advertises Slack for unrestricted pinned approvals only on a configured factory", async () => {
  const { seed, live } = demoAgent(NOW, OWNER);
  const digest = `sha256:${"c".repeat(64)}`;
  const events = toEvents([...seed, ...live.map((f) => ({ ...f, at: NOW }))]).map((event) =>
    event.type === "run.created"
      ? { ...event, payload: { ...event.payload, configDigest: digest } }
      : event,
  );
  const policies = staticPolicies({ [digest]: { review: { decisions: ["approve"] } } });
  const source = memorySource(events, { now: () => NOW, policies });
  const channels = async (s: typeof source) =>
    (await s.inbox()).find((i) => i.kind === "approval")?.approval.friction.channels;
  expect(await channels(source)).toEqual(["web", "github_review"]);
  expect(
    await channels(memorySource(events, { now: () => NOW, policies, slackEnabled: true })),
  ).toEqual(["web", "github_review", "slack"]);
  source.enableSlack?.();
  source.enableSlack?.();
  expect(await channels(source)).toEqual(["web", "github_review", "slack"]);
  source.usePolicies?.(staticPolicies({ [digest]: { review: { channels: ["github_review"] } } }));
  expect(await channels(source)).toEqual(["github_review"]);
  source.usePolicies?.(policies);
  expect(await channels(source)).toEqual(["web", "github_review", "slack"]);
});

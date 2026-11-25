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
import { memorySource, toEvents } from "../src/index.ts";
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
  const facts = [...seed, ...live.map((f) => ({ ...f, at: NOW }))].map((f) =>
    f.type === "run.created" ? { ...f, payload: { ...f.payload, configDigest: digest } } : f,
  );
  const source = memorySource(toEvents(facts), { now: () => NOW });
  const pending = Promise.withResolvers<{ content: Uint8Array }>();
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
  pending.resolve({ content });
  const body = (await (await response).json()) as RunDetailResponse;
  expect(body.approvals?.at(-1)).toMatchObject({
    rules: { reason: true, decisions: ["approve"], channels: ["github_review"] },
    viewer: { canDecide: false, refusal: "invalid_decision" },
  });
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

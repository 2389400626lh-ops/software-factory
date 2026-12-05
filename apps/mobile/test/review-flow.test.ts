import type { ApprovalAsk, ApprovalView, GateRow, RunDetailResponse } from "@agentrail/contracts";
import { type ClientError, createClient, type Result } from "@agentrail/sdk";
import { describe, expect, it, vi } from "vitest";
import { createRunReviewController, type ReviewClient } from "../src/review/controller.ts";
import { parseUnifiedDiff } from "../src/review/diff-parser.ts";

const runId = "r_demo";
const first = "a".repeat(64);
const next = "b".repeat(64);
const spec = "c".repeat(64);
const log = "d".repeat(64);
const diff = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,2 @@",
  "-old",
  "+new",
  " context",
  "@@ -8,0 +9 @@",
  "+another",
  "diff --git a/src/b.ts b/src/b.ts",
  "deleted file mode 100644",
  "--- a/src/b.ts",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-deleted",
].join("\n");

describe("unified diff previews", () => {
  it("splits files and hunks and counts changed lines without counting file headers", () => {
    const parsed = parseUnifiedDiff(diff);
    expect(parsed.truncated).toBe(false);
    expect(parsed.files).toMatchObject([
      {
        path: "src/a.ts",
        additions: 2,
        deletions: 1,
        hunks: [
          { header: "@@ -1,2 +1,2 @@", lines: ["-old", "+new", " context"] },
          { header: "@@ -8,0 +9 @@", lines: ["+another"] },
        ],
      },
      { path: "src/b.ts", additions: 0, deletions: 1, hunks: [{ lines: ["-deleted"] }] },
    ]);
  });

  it("parses standalone file headers without mistaking hunk content for a file header", () => {
    const patch =
      "--- old\n+++ new\n@@ -1 +1 @@\n--- content\n+++ content\n--- /dev/null\n+++ added\n@@ -0,0 +1 @@\n+text";
    expect(parseUnifiedDiff(patch).files).toMatchObject([
      {
        path: "new",
        additions: 1,
        deletions: 1,
        hunks: [{ lines: ["--- content", "+++ content"] }],
      },
      { path: "added", additions: 1, deletions: 0 },
    ]);
  });

  it("enforces the line cap and bounds UTF-8 text without splitting a character", () => {
    const lines = parseUnifiedDiff(diff, { maxLines: 5 });
    expect(lines).toMatchObject({ truncated: true, files: [{ additions: 0, deletions: 1 }] });
    expect(parseUnifiedDiff("résumé 🌿", { maxBytes: 11 })).toEqual({
      files: [],
      text: "résumé ",
      truncated: true,
    });
    expect(parseUnifiedDiff("a\n", { maxLines: 1 }).truncated).toBe(false);
  });

  it("keeps an ordinary content artifact available as text", () => {
    expect(parseUnifiedDiff("Plan\n\nShip it.")).toEqual({
      files: [],
      text: "Plan\n\nShip it.",
      truncated: false,
    });
  });
});

const gate: GateRow = {
  name: "tests",
  kind: "command",
  enforcement: "hard_mandatory",
  state: "done",
  result: "pass",
  artifactHash: first,
  evidence: [{ kind: "log", hash: log }],
};
const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = (code: string, status?: number): Result<never> => ({
  ok: false,
  error: { message: code, code, ...(status === undefined ? {} : { status }) },
});
const actor = { kind: "system", component: "test" } as const;
const time = "2026-12-04T00:00:00Z";
const event = <T extends string, P>(
  id: `test:${number}`,
  type: T,
  payload: P,
  stream = `run:${runId}`,
) => ({
  id,
  node: "test",
  seq: Number(id.split(":")[1]),
  hlc: id,
  type,
  typeVersion: 1 as const,
  stream,
  actor,
  occurredAt: time,
  payload,
});

function setup(riskTier?: RunDetailResponse["run"]["riskTier"]) {
  const workItem = { id: "w_test", title: "Review change" };
  const workflow = { name: "standard", version: 1 };
  const cost = { usd: 0 };
  const timeSpent = { activeMs: 0, wallMs: 0 };
  const gates = {
    total: 1,
    passed: 1,
    failed: 0,
    advisory: 0,
    inconclusive: 0,
    error: 0,
    waived: 0,
    pending: 0,
  };
  const approval: ApprovalView = {
    approvalId: "a_review",
    stage: { id: "review", attempt: 1 },
    policy: "standard",
    bindsTo: [
      { name: "change", hash: first },
      { name: "spec", hash: spec },
    ],
    status: "open",
    quorum: [],
    excluded: [],
    decisions: [],
    viewer: { canDecide: true },
  };
  const ask: ApprovalAsk = {
    approvalId: approval.approvalId,
    policy: approval.policy,
    approving: [
      { name: "change", hash: first, type: "text/diff" },
      { name: "spec", hash: spec, type: "text/spec" },
    ],
    quorum: { required: 1, received: 0 },
    friction: {
      channels: ["mobile_push", "web"],
      viewArtifact: riskTier === "medium",
      reason: false,
    },
  };
  const detail: RunDetailResponse = {
    run: {
      id: runId,
      workItem,
      workflow,
      status: "awaiting_approval",
      stages: [],
      gates,
      cost,
      time: timeSpent,
      createdAt: time,
      updatedAt: time,
      ...(riskTier ? { riskTier } : {}),
    },
    approvals: [approval],
    events: [],
    evidence: [
      {
        runId,
        workItem,
        workflow,
        evidenceHash: first,
        approving: ask.approving,
        gates: [gate],
        gateSummary: gates,
        claims: [],
        cost,
        time: timeSpent,
      },
    ],
  };
  const requestErrors: ClientError[] = [];
  const writes: { key: string | null; body: unknown }[] = [];
  const wire = createClient({
    baseUrl: "https://factory.example",
    bearer: "test-token-review",
    fetch: async (_url, init) => {
      writes.push({
        key: new Headers(init.headers).get("idempotency-key"),
        body: JSON.parse(String(init.body)),
      });
      const error = requestErrors.shift();
      if (!error) {
        approval.status = "satisfied";
        return Response.json({ ok: true }, { status: 202 });
      }
      if (!error.status) throw new Error(error.message);
      return Response.json(
        { ok: false, error: error.message, code: error.code },
        { status: error.status },
      );
    },
  });
  const getBlob = vi.fn(async (hash: string) =>
    ok(
      new TextEncoder().encode(
        hash === log ? "gate passed\n".repeat(1500) : hash === spec ? "# Plan" : diff,
      ),
    ),
  );
  const listInbox = vi.fn<ReviewClient["listInbox"]>(async () =>
    ok([
      {
        kind: "approval",
        id: approval.approvalId,
        title: workItem.title,
        workItem,
        workflow,
        run: { id: runId, status: "awaiting_approval" },
        owner: { kind: "system", id: "test" },
        mine: true,
        why: "Review",
        since: time,
        stages: [],
        actions: [],
        approval: ask,
      },
    ]),
  );
  const client: ReviewClient = {
    getRun: async () => ok(structuredClone(detail)),
    listInbox,
    getBlob,
    actOnRun: wire.actOnRun.bind(wire),
    streamEvents: wire.streamEvents.bind(wire),
  };
  let key = 0;
  const controller = createRunReviewController({
    client,
    runId,
    serverOrigin: "https://factory.example",
    workspaceId: "ws-demo",
    deviceSessionId: "session-1",
    newIdempotencyKey: () => `test-key-${++key}`,
  });
  return { controller, requestErrors, writes, getBlob, detail, approval, ask, listInbox, client };
}

describe("run review controller", () => {
  it("approves low-risk in one tap and retries the same write with the same header", async () => {
    const { controller, requestErrors, writes, approval } = setup("low");
    requestErrors.push({ message: "Network dropped" });
    await controller.reload();
    expect(controller.getSnapshot().approvalState?.canApprove).toBe(true);
    expect(await controller.submit("approve")).toMatchObject({ ok: false });
    expect(await controller.submit("approve")).toMatchObject({ ok: true });
    expect(writes).toEqual(
      Array(2).fill({
        key: "test-key-1",
        body: {
          kind: "decide",
          approvalId: approval.approvalId,
          bindsTo: approval.bindsTo,
          decision: "approve",
        },
      }),
    );
    expect(controller.getSnapshot().approvalState?.canApprove).not.toBe(true);
  });

  it("unlocks medium-risk approval only once all current bound previews have been opened", async () => {
    const { controller, getBlob, approval } = setup("medium");
    await controller.reload();
    expect(getBlob).not.toHaveBeenCalled();
    expect(controller.getSnapshot().approvalState?.mode).toBe("require_diff");
    controller.markDiffViewed(approval.approvalId, spec);
    await controller.loadDiff(first);
    expect(controller.getSnapshot().approvalState?.canApprove).toBe(false);
    controller.markDiffViewed(approval.approvalId, first);
    controller.markDiffViewed("different-approval", spec);
    expect(controller.getSnapshot().approvalState?.canApprove).toBe(false);
    expect(await controller.loadDiff(spec)).toMatchObject({ ok: true, value: { text: "# Plan" } });
    controller.markDiffViewed(approval.approvalId, spec);
    expect(controller.getSnapshot().approvalState?.canApprove).toBe(true);
  });

  it("accepts the SSE decision echo before the 202 without invalidating the review or changing the retry key", async () => {
    const { controller, approval, client, requestErrors, writes } = setup("low");
    await controller.reload();
    requestErrors.push({ message: "Network dropped" });
    expect((await controller.submit("approve")).ok).toBe(false);

    const actOnRun = client.actOnRun;
    client.actOnRun = (...args) => {
      controller.handleEvent(
        event("test:1", "approval.decided", { runId, approvalId: approval.approvalId }),
      );
      return actOnRun(...args);
    };
    const modes: (string | undefined)[] = [];
    const unsubscribe = controller.subscribe(() => {
      modes.push(controller.getSnapshot().approvalState?.mode);
    });
    expect(await controller.submit("approve")).toMatchObject({ ok: true });
    unsubscribe();

    expect(modes).not.toContain("stale");
    expect(writes.map(({ key }) => key)).toEqual(["test-key-1", "test-key-1"]);
    expect(controller.getSnapshot().approval?.status).toBe("satisfied");
  });

  for (const [label, patch] of [
    ["truncated diff", `diff --git a/text b/text\n@@ -0,0 +1,4000 @@\n${"+line\n".repeat(4000)}`],
    ["binary patch", "diff --git a/icon b/icon\nGIT binary patch\nliteral 3\nKcmZQzWC8#H2LJ>B"],
  ] as const) {
    it(`locks approval and opens a web handoff for a ${label}`, async () => {
      const { controller, approval, getBlob, writes } = setup("medium");
      getBlob.mockResolvedValueOnce(ok(new TextEncoder().encode(patch)));
      await controller.reload();
      expect(await controller.loadDiff(first)).toMatchObject({
        ok: true,
        value: { truncated: true },
      });
      controller.markDiffViewed(approval.approvalId, first);
      await controller.loadDiff(spec);
      controller.markDiffViewed(approval.approvalId, spec);
      expect(controller.getSnapshot().approvalState).toMatchObject({
        mode: "web_only",
        canApprove: false,
        webHandoffUrl: "https://factory.example/web/workspaces/ws-demo/runs/r_demo",
      });
      expect((await controller.submit("approve")).ok).toBe(false);
      expect(writes).toHaveLength(0);
    });
  }

  it("preserves all Markdown prose around a fenced diff in a non-diff artifact", async () => {
    const { controller, getBlob, ask } = setup("medium");
    ask.approving = ask.approving.map((item) =>
      item.hash === spec ? { ...item, type: "text/markdown" } : item,
    );
    const text = [
      "# Change plan",
      "",
      "Review the example.",
      "```diff",
      diff,
      "```",
      "Keep this note.",
    ].join("\n");
    getBlob.mockResolvedValueOnce(ok(new TextEncoder().encode(text)));
    await controller.reload();
    expect(await controller.loadDiff(spec)).toEqual(ok({ files: [], text, truncated: false }));
  });

  for (const tier of ["high", undefined] as const) {
    it(`routes ${tier ?? "unclassified"} reviews to the unclaimed workspace URL`, async () => {
      const { controller, writes } = setup(tier);
      await controller.reload();
      expect(controller.getSnapshot().approvalState).toMatchObject({
        mode: "web_only",
        webHandoffUrl: "https://factory.example/web/workspaces/ws-demo/runs/r_demo",
      });
      for (const decision of ["approve", "request_changes", "reject"] as const)
        expect((await controller.submit(decision, "Review in browser")).ok).toBe(false);
      expect(writes).toHaveLength(0);
    });
  }

  for (const source of ["409", "SSE"] as const) {
    it(`clears diff views and blocks writes when ${source} invalidates the binding`, async () => {
      const { controller, requestErrors, writes, approval, ask } = setup("medium");
      await controller.reload();
      const inspect = async (hash: string) => {
        await controller.loadDiff(hash);
        controller.markDiffViewed(approval.approvalId, hash);
      };
      await inspect(first);
      await inspect(spec);
      if (source === "409") {
        requestErrors.push({ status: 409, code: "stale_binding", message: "Revision changed" });
        await controller.submit("approve");
      } else {
        const update = { manifest: { name: "change", hash: next } };
        controller.handleEvent(event("test:1", "artifact.recorded", update, "run:r_other"));
        expect(controller.getSnapshot().approvalState?.canApprove).toBe(true);
        controller.handleEvent(event("test:2", "artifact.recorded", update));
      }
      expect(controller.getSnapshot().approvalState?.mode).toBe("stale");
      const writeCount = writes.length;
      expect((await controller.submit("approve")).ok).toBe(false);
      expect(writes).toHaveLength(writeCount);

      approval.bindsTo = approval.bindsTo.map((item) =>
        item.name === "change" ? { ...item, hash: next } : item,
      );
      ask.approving = ask.approving.map((item) =>
        item.name === "change" ? { ...item, hash: next } : item,
      );
      await controller.reload();
      expect(controller.getSnapshot().approvalState?.mode).toBe("require_diff");
      await inspect(next);
      expect(controller.getSnapshot().approvalState?.canApprove).toBe(false);
      await inspect(spec);
      expect(await controller.submit("approve")).toMatchObject({ ok: true });
      expect(writes.at(-1)?.key).toBe(source === "409" ? "test-key-2" : "test-key-1");
    });
  }

  it("requires non-blank comments and gives a different decision its own key", async () => {
    const { controller, requestErrors, writes } = setup("low");
    await controller.reload();
    expect(await controller.submit("request_changes", "  ")).toMatchObject({
      ok: false,
      error: { code: "reason_required" },
    });
    expect((await controller.submit("reject")).ok).toBe(false);
    expect(writes).toHaveLength(0);
    requestErrors.push({ message: "Try again" });
    await controller.submit("request_changes", " Fix the tests. ");
    await controller.submit("reject", "Please close this.");
    expect(writes).toMatchObject([
      { key: "test-key-1", body: { decision: "request_changes", comment: "Fix the tests." } },
      { key: "test-key-2", body: { decision: "reject", comment: "Please close this." } },
    ]);
  });

  for (const code of [
    "channel_not_allowed",
    "separation_of_duties",
    "already_decided",
    "reason_required",
  ] as const) {
    it(`surfaces ${code} as a structured server refusal`, async () => {
      const { controller, requestErrors } = setup("low");
      await controller.reload();
      requestErrors.push({ status: 409, message: "Refused", code });
      await controller.submit("approve");
      expect(controller.getSnapshot().refusal?.code).toBe(code);
      expect(controller.getSnapshot().approvalState?.canApprove).toBe(code === "reason_required");
    });
  }

  it("fetches current gate logs on demand and keeps the tail of an oversized log", async () => {
    const { controller, getBlob } = setup("low");
    const tail = "Final failure: résumé 🌿";
    const text = `Opening diagnostic\n${"step complete 🌿\n".repeat(5000)}${tail}`;
    getBlob.mockResolvedValueOnce(ok(new TextEncoder().encode(text)));
    await controller.reload();
    expect(getBlob).not.toHaveBeenCalled();
    expect(await controller.loadGateLog(log)).toMatchObject({
      ok: true,
      value: { truncated: true, text: `${"step complete 🌿\n".repeat(499)}${tail}` },
    });
    expect(getBlob).toHaveBeenCalledWith(log);
    expect((await controller.loadGateLog(first)).ok).toBe(false);
  });

  it("keeps a disabled decision when the matching inbox row could not load", async () => {
    const { controller, listInbox } = setup("low");
    listInbox.mockResolvedValueOnce(fail("transport_error"));
    await controller.reload();
    expect(controller.getSnapshot().detail?.run.id).toBe(runId);
    expect(controller.getSnapshot().approvalState?.canApprove).not.toBe(true);
  });

  it("resumes the run stream from the snapshot and invalidates an open approval on a new event", async () => {
    const { controller, detail, client } = setup("low");
    const opening = event("test:1", "run.risk_classified", {
      runId,
      tier: "low",
      rule: "default",
    } as const);
    detail.events.push(opening);
    let cursor: string | undefined;
    let streamedRun: string | undefined;
    const modes: (string | undefined)[] = [];
    client.streamEvents = async function* (options) {
      cursor = options?.lastEventId;
      streamedRun = options?.runId;
      yield opening;
      modes.push(controller.getSnapshot().approvalState?.mode);
      yield event("test:2", "approval.invalidated", { runId, currentHash: next });
      modes.push(controller.getSnapshot().approvalState?.mode);
      options?.onEnd?.();
    };
    await controller.reload();
    await controller.watch(new AbortController().signal);
    expect(cursor).toBe(opening.id);
    expect(streamedRun).toBe(runId);
    expect(modes).toEqual(["approve_ready", "stale"]);
  });

  it("blocks another write while an accepted decision is still absent from the read model", async () => {
    const { controller, client } = setup("low");
    client.actOnRun = async () => ok({ ok: true });
    await controller.reload();
    expect((await controller.submit("approve")).ok).toBe(true);
    expect(controller.getSnapshot().approvalState?.canApprove).toBe(false);
  });

  it("requires reinspection after a stale one-tap approval", async () => {
    const { controller, approval } = setup("low");
    await controller.reload();
    controller.handleEvent(event("test:1", "approval.invalidated", { runId, currentHash: next }));
    await controller.reload();
    expect(controller.getSnapshot().approvalState?.mode).toBe("require_diff");
    for (const { hash } of approval.bindsTo) {
      await controller.loadDiff(hash);
      controller.markDiffViewed(approval.approvalId, hash);
    }
    expect(controller.getSnapshot().approvalState?.canApprove).toBe(true);
  });
});

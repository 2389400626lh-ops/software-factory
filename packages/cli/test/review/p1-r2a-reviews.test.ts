import { expect, it } from "vitest";
import { reviewer, second, setup } from "../../../workflow/test/fixture.ts";
import { createReviewBridge } from "../../src/up-reviews.ts";

async function waitingReview() {
  const t = await setup();
  const id = await t.submit();
  await t.drain();
  const head = (await t.view(id)).artifacts.change?.git?.commit;
  if (!head) throw Error("missing change");
  return { t, review: { user: { login: "reviewer", type: "User" }, commit_id: head } };
}

// REV-01: both positions are visible in one response. Observe which decision the bridge forwards.
it("uses the reviewer's latest substantive position on the current head", async () => {
  const { t, review } = await waitingReview();
  const decisions: string[] = [];
  const bridge = createReviewBridge({
    runs: t.engine,
    onWarning: () => {},
    get: async () =>
      Response.json([
        { ...review, id: 10, state: "APPROVED" },
        { ...review, id: 11, state: "CHANGES_REQUESTED", body: "Please add a test." },
      ]),
    coordinator: {
      dismissReview: async () => {},
      finishReviews: async () => {},
      async act(_id, action) {
        if (action.kind === "decide") decisions.push(action.decision);
        return { ok: true, value: undefined };
      },
    },
  });
  await bridge.poll();
  expect(decisions).toEqual(["request_changes"]);
});

// REV-02: a quiet first page has its own ETag; the last page can still gain a review.
it("rechecks the last review page after a 304 on the first page", async () => {
  const { t, review } = await waitingReview();
  let secondPoll = false;
  const next = "https://forge.example/page2";
  const bridge = createReviewBridge({
    runs: t.engine,
    onWarning: () => {},
    coordinator: {
      dismissReview: async () => {},
      finishReviews: async () => {},
      act: async () => ({ ok: true, value: undefined }),
    },
    async get(path, etag) {
      if (path === next)
        return Response.json(secondPoll ? [{ ...review, id: 102, state: "APPROVED" }] : []);
      const headers = { etag: '"first"', link: `<${next}>; rel="next"` };
      if (etag) return new Response(null, { status: 304, headers });
      return Response.json([{ ...review, id: 1, state: "COMMENTED" }], { headers });
    },
  });
  expect(await bridge.poll()).toBe(0);
  secondPoll = true;
  expect(await bridge.poll()).toBe(1);
});

// P1-F5 (REV-01): a later comment takes no position, so the approval before it still counts; a
// dismissed review counts for nothing; another reviewer's changes request goes first.
it("keeps a position through a later comment, and forwards changes requests first", async () => {
  const { t, review } = await waitingReview();
  const decisions: string[] = [];
  const other = { ...review, user: { login: "second", type: "User" } };
  const third = { ...review, user: { login: "third", type: "User" } };
  const bridge = createReviewBridge({
    runs: t.engine,
    onWarning: () => {},
    get: async () =>
      Response.json([
        { ...review, id: 20, state: "APPROVED" },
        { ...review, id: 21, state: "COMMENTED", body: "Nice." },
        { ...third, id: 22, state: "DISMISSED" },
        { ...other, id: 23, state: "CHANGES_REQUESTED", body: "Rename it." },
      ]),
    coordinator: {
      dismissReview: async () => {},
      finishReviews: async () => {},
      async act(_id, action) {
        if (action.kind === "decide") decisions.push(action.decision);
        return { ok: false, error: { code: "not_eligible", message: "probe" } };
      },
    },
  });
  await bridge.poll();
  expect(decisions).toEqual(["request_changes", "approve"]);
});

async function waitingForQuorum(count = 2) {
  const t = await setup({
    approvers: [reviewer, second, { kind: "user", id: "third" }],
    docs: [
      {
        file: ".factory/workflows/two.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "WorkflowTemplate",
          metadata: { name: "two", version: 1 },
          extends: "dev.issue-to-pr@1",
          spec: { approvals: { review: { count } } },
        },
      },
    ],
  });
  const id = await t.submit({ workflow: "two" });
  await t.drain();
  const head = (await t.view(id)).artifacts.change?.git?.commit;
  const first = {
    id: 1,
    commit_id: head,
    user: { login: reviewer.id, type: "User" },
    state: "APPROVED",
    body: "Looks good.",
  };
  const reviews = [first];
  const connect = () =>
    createReviewBridge({
      runs: t.engine,
      coordinator: t.coordinator,
      onWarning: (msg) => {
        throw Error(msg);
      },
      get: async (path) => Response.json(path.includes("/comments?") ? [] : reviews),
    });
  const bridge = connect();
  expect(await bridge.poll()).toBe(1);
  expect((await t.view(id)).status).toBe("awaiting_approval");
  expect(Object.values((await t.view(id)).approvals)[0]?.decisions[0]?.githubReviewId).toBe(1);
  return { t, id, reviews, first, bridge, connect };
}

it("invalidates a counted vote dismissed between polls, even after a bridge restart", async () => {
  const { t, id, reviews, first, connect } = await waitingForQuorum();
  const bridge = connect();
  first.state = "DISMISSED";
  reviews.push({ ...first, id: 2, user: { login: second.id, type: "User" }, state: "APPROVED" });
  expect(await bridge.poll()).toBe(0);
  await t.drain();
  const reopened = await t.view(id);
  expect(reopened.status).toBe("awaiting_approval");
  expect(Object.values(reopened.approvals).map((a) => a.status)).toEqual(["invalidated", "open"]);
  expect(await bridge.poll()).toBe(1);
  await t.drain();
  expect((await t.view(id)).status).toBe("awaiting_approval");
  expect(await bridge.poll()).toBe(0);
  reviews.push({ ...first, id: 3, state: "APPROVED" });
  expect(await bridge.poll()).toBe(1);
  expect(Object.values((await t.view(id)).approvals).at(-1)?.status).toBe("satisfied");
});

it("replays a still-valid GitHub vote after a dismissal, once per round", async () => {
  const { t, id, reviews, first, bridge } = await waitingForQuorum(3);
  reviews.push({ ...first, id: 2, user: { login: second.id, type: "User" } });
  expect(await bridge.poll()).toBe(1);
  first.state = "DISMISSED";
  expect(await bridge.poll()).toBe(0);
  await t.drain();
  expect(await bridge.poll()).toBe(1);
  expect(await bridge.poll()).toBe(0);
  const current = Object.values((await t.view(id)).approvals).at(-1);
  expect(current?.decisions.map((d) => d.githubReviewId)).toEqual([2]);
  expect((await t.checkLog()).matches).toBe(true);
});

it("delivers a later changes request from a reviewer whose GitHub vote was already counted", async () => {
  const { t, reviews, first, bridge } = await waitingForQuorum();
  reviews.push({
    ...first,
    id: 2,
    state: "CHANGES_REQUESTED",
    body: "Please cover the null case.",
  });
  expect(await bridge.poll()).toBe(1);
  await t.drain();
  expect(t.executor.requests.at(-1)?.feedback).toMatchObject({
    cause: "changes_requested",
    text: "Please cover the null case.",
  });
});

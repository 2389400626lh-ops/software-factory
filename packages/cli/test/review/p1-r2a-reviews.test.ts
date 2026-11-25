import { expect, it } from "vitest";
import { setup } from "../../../workflow/test/fixture.ts";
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
it.skip("uses the reviewer's latest substantive position on the current head", async () => {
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
it.skip("rechecks the last review page after a 304 on the first page", async () => {
  const { t, review } = await waitingReview();
  let secondPoll = false;
  const next = "https://forge.example/page2";
  const bridge = createReviewBridge({
    runs: t.engine,
    onWarning: () => {},
    coordinator: { act: async () => ({ ok: true, value: undefined }) },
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

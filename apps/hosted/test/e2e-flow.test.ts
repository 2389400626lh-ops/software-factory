import { createHash } from "node:crypto";
import type { RunDetailResponse } from "@agentrail/contracts";
import { validate } from "@agentrail/contracts";
import { expect, it } from "vitest";
import { fixture, model, repo } from "./fixture.ts";

for (const shared of [false, true]) {
  it(`applies the reviewed diff with ${shared ? "a second reviewer" : "a solo owner"}`, async () => {
    const f = await fixture();
    try {
      const c = f.client();
      await c.register();
      const w = await c.workspace(),
        root = `/api/hosted/workspaces/${w.id}`;
      const reviewer = shared ? f.client() : c;
      if (shared) {
        const email = "reviewer@example.test";
        await reviewer.register(email);
        await c.json("POST", `${root}/members`, { email, role: "reviewer" }, 201);
        await reviewer.json("POST", `${root}/select`, {});
      }
      const form = {
        title: "Document the release process",
        workflow: "dev.issue-to-pr",
        repo: repo.fullName,
      };
      const work = "/api/v0/work-items";
      await c.json("POST", work, form, 400);
      await c.json("PUT", `${root}/model-keys`, model);
      await c.json("POST", work, form, 400);
      await c.json("POST", `${root}/repos`, repo, 201);
      await c.json("POST", work, { ...form, repo: "someone/private" }, 400);
      expect(
        (await c.json<{ intake: unknown[] }[]>("GET", "/api/v0/workflows"))[0]?.intake,
      ).toContainEqual({ source: "web" });
      expect(
        (await c.json<{ basis: { note: string } }>("POST", "/api/v0/estimate", form)).basis.note,
      ).toContain("anthropic");
      const { runId } = await c.json<{ runId: string }>("POST", work, form, 202),
        path = `/api/v0/runs/${runId}`;
      async function wait(status: string) {
        for (let i = 0; i < 150; i++) {
          const r: RunDetailResponse = await c.json("GET", path);
          if (r.run.status === status) return r;
          await new Promise((r) => setTimeout(r, 20));
        }
        throw Error(`Run did not reach ${status}`);
      }
      const detail = await wait("awaiting_approval"),
        approval = detail.approvals!.at(-1)!;
      expect(detail.transcripts?.[0]?.stage).toEqual({ id: "implement", attempt: 1 });
      expect(detail.run.cost).toMatchObject({ usd: 0, inputTokens: 250, outputTokens: 120 });
      expect(detail.run.time.activeMs).toBe(120);
      expect(approval.viewer.canDecide).toBe(!shared);
      expect(
        (await reviewer.json<RunDetailResponse>("GET", path)).approvals?.at(-1)?.viewer.canDecide,
      ).toBe(true);
      expect(JSON.stringify(await reviewer.json("GET", "/api/v0/inbox"))).toContain(runId);
      expect(
        detail.events.filter(
          (e) => e.type === "gate.result_recorded" && e.payload.result === "pass",
        ),
      ).toHaveLength(5);
      const hash = approval.bindsTo.find((b) => b.name === "change")!.hash;
      const blob = await c.request("GET", `/api/v0/blobs/${hash}`),
        diff = await blob.text();
      expect(diff).toContain("diff --git");
      expect(`sha256:${createHash("sha256").update(diff).digest("hex")}`).toBe(hash);
      const action = {
        kind: "decide",
        decision: "approve",
        approvalId: approval.approvalId,
        bindsTo: approval.bindsTo,
      };
      expect(
        (
          await c.json<{ code: string }>(
            "POST",
            `${path}/actions`,
            { ...action, bindsTo: [{ name: "change", hash: `sha256:${"0".repeat(64)}` }] },
            409,
          )
        ).code,
      ).toBe("stale_binding");
      const b = f.client();
      await b.register("other@example.test");
      await b.workspace("Other");
      await b.json("GET", path, undefined, 404);
      await b.json("GET", `/api/v0/blobs/${hash}`, undefined, 404);
      const last = detail.events.at(-1)?.id;
      const live = await c.request("GET", `${path}/events?lastEventId=${last}`),
        reader = live.body?.getReader();
      expect(live.headers.get("content-type")).toContain("text/event-stream");
      if (!reader) throw Error("Missing SSE stream");
      let frames = "";
      try {
        if (shared) {
          const refusal = await c.request("POST", `${path}/actions`, action);
          expect(refusal.ok).toBe(false);
          expect(await refusal.json()).toMatchObject({ code: "separation_of_duties" });
        }
        await reviewer.json("POST", `${path}/actions`, action, 202);
        while (!frames.includes('"to":"succeeded"')) {
          const chunk = await reader.read();
          if (chunk.done) break;
          frames += new TextDecoder().decode(chunk.value);
        }
        expect(frames).toContain("approval.decided");
        expect(frames).toContain('"to":"succeeded"');
      } finally {
        await reader.cancel();
      }
      const result = await wait("succeeded");
      for (const event of result.events) expect(validate("Event", event).ok).toBe(true);
      expect(result.events.find((e) => e.type === "approval.decided")?.actor).toEqual({
        kind: "user",
        id: (await reviewer.json<{ user: { id: string } }>("GET", "/api/hosted/session")).user.id,
      });
    } finally {
      await f.close();
    }
  }, 15000);
}

it("recovers the review after restart, revises the artifact, and records a rejection", async () => {
  const f = await fixture({ delayMs: 20 }),
    c = f.client();
  await c.register();
  const w = await c.workspace(),
    root = `/api/hosted/workspaces/${w.id}`;
  let restarted: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    await c.json("PUT", `${root}/model-keys`, model);
    await c.json("POST", `${root}/repos`, repo, 201);
    const { runId } = await c.json<{ runId: string }>(
        "POST",
        "/api/v0/work-items",
        { title: "Document review revisions" },
        202,
      ),
      path = `/api/v0/runs/${runId}`;
    await f.stop();
    restarted = await fixture({ dataDir: f.dir, delayMs: 5 });
    const fresh = restarted.client();
    await fresh.json("POST", "/api/hosted/auth/login", {
      email: "owner@example.test",
      password: "test-password",
    });
    await fresh.json(
      "POST",
      `${root}/model-keys/${(await fresh.json<{ keys: { id: string }[] }>("GET", `${root}/model-keys`)).keys[0]?.id}/verify`,
      {},
    );
    const before = await fresh.json<RunDetailResponse>("GET", path),
      approval = before.approvals?.at(-1);
    if (!approval) throw Error("Missing durable approval");
    await fresh.json("POST", `${path}/actions`, { kind: "rerun_gate", gate: "tests" }, 202);
    const action = {
      kind: "decide",
      decision: "request_changes",
      comment: "Add a worked example.",
      approvalId: approval.approvalId,
      bindsTo: approval.bindsTo,
    };
    await fresh.json("POST", `${path}/actions`, action, 202);
    let latest = await fresh.json<RunDetailResponse>("GET", path);
    for (let i = 0; i < 80 && latest.run.status !== "awaiting_approval"; i++) {
      await new Promise((r) => setTimeout(r, 15));
      latest = await fresh.json<RunDetailResponse>("GET", path);
    }
    const newer = latest.approvals?.at(-1);
    if (!newer) throw Error("No revised approval");
    expect(newer.approvalId).not.toBe(approval.approvalId);
    expect(newer.bindsTo).not.toEqual(approval.bindsTo);
    await fresh.json("POST", `${path}/actions`, { ...action, decision: "approve" }, 409);
    await fresh.json(
      "POST",
      `${path}/actions`,
      {
        kind: "decide",
        decision: "reject",
        comment: "This change is no longer needed.",
        bindsTo: newer.bindsTo,
        approvalId: newer.approvalId,
      },
      202,
    );
    expect((await fresh.json<RunDetailResponse>("GET", path)).run.status).toBe("rejected");
  } finally {
    await restarted?.close();
    await f.close();
  }
}, 15000);

import { expect, it } from "vitest";
import { fixture, model, repo } from "./fixture.ts";

it("refuses a stale tab's snapshots, streams and writes after switching workspaces", async () => {
  const f = await fixture({ executorMode: "simulated" });
  try {
    const c = f.client();
    await c.register();
    async function provision(name: string) {
      const w = await c.workspace(name);
      const root = `/api/hosted/workspaces/${w.id}`;
      await c.json("PUT", `${root}/model-keys`, model);
      await c.json("POST", `${root}/repos`, repo, 201);
      return w.id;
    }
    const first = await provision("First");
    const form = { title: "Shared draft", repo: repo.fullName };
    const stale = { "x-factory-workspace": first };
    expect((await c.request("POST", "/api/v0/estimate", form, stale)).status).toBe(200);
    const second = await provision("Second");
    for (const [method, path, body, headers] of [
      ["POST", "/api/v0/work-items", form, stale],
      ["GET", "/api/v0/runs", undefined, stale],
      ["GET", `/api/v0/events?expectedWorkspace=${first}`, undefined, {}],
      [
        "GET",
        `/api/v0/events?expectedWorkspace=${second}&expectedWorkspace=${first}`,
        undefined,
        {},
      ],
      ["GET", `/api/v0/runs/r_1/events?expectedWorkspace=${first}`, undefined, {}],
      ["GET", `/api/v0/runs/r_1/session?expectedWorkspace=${first}`, undefined, {}],
    ] as const) {
      const r = await c.request(method, path, body, headers);
      if (r.status !== 409) await r.body?.cancel();
      expect(r.status).toBe(409);
      expect(await r.json()).toMatchObject({ ok: false, code: "workspace_changed" });
    }
    expect(await c.json("GET", "/api/v0/work-items")).toEqual([]);
    expect(
      (await c.request("POST", "/api/v0/work-items", form, { "x-factory-workspace": second }))
        .status,
    ).toBe(202);
    const live = await c.request("GET", `/api/v0/events?expectedWorkspace=${second}`);
    try {
      expect(live.headers.get("content-type")).toContain("text/event-stream");
    } finally {
      await live.body?.cancel();
    }
    await c.json("POST", `/api/hosted/workspaces/${first}/select`, {});
    expect(await c.json("GET", "/api/v0/work-items")).toEqual([]);
    expect((await c.request("POST", "/api/v0/work-items", form, stale)).status).toBe(202);
    const current = await c.request("GET", "/api/v0/runs", undefined, stale);
    const cursor = current.headers.get("x-factory-event-head");
    expect(cursor).toBeTruthy();
    const resumed = await c.request(
      "GET",
      `/api/v0/events?lastEventId=${encodeURIComponent(cursor ?? "")}&expectedWorkspace=${first}`,
    );
    try {
      expect(resumed.headers.get("content-type")).toContain("text/event-stream");
    } finally {
      await resumed.body?.cancel();
    }
  } finally {
    await f.close();
  }
}, 15000);

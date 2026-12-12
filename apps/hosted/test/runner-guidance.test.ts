import type { RunDetailResponse } from "@agentrail/contracts";
import { expect, it } from "vitest";
import { fixture, repo } from "./fixture.ts";

it("accepts queued feedback once and refuses undeliverable guidance on an active hosted claim", async () => {
  const f = await fixture({ executorMode: "simulated" });
  try {
    const c = f.client();
    await c.register();
    const w = await c.workspace();
    const root = `/api/hosted/workspaces/${w.id}`;
    await c.json("POST", root + "/repos", repo, 201);
    const { token } = await c.json<{ token: string }>(
      "POST",
      root + "/runners",
      { name: "laptop" },
      201,
    );
    async function runner(endpoint: string, body: unknown) {
      const r = await fetch(f.origin + "/api/hosted/runner/" + endpoint, {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(r.status).toBe(200);
      return r.json();
    }
    await runner("heartbeat", { capabilities: { codex: true } });
    const { runId } = await c.json<{ runId: string }>(
      "POST",
      "/api/v0/work-items",
      { title: "Parser docs" },
      202,
    );
    const path = "/api/v0/runs/" + runId;
    const guide = (message: string, live?: string) =>
      c.request("POST", path + "/actions", { kind: "guide", message, live });
    expect((await guide("Cover empty input")).status).toBe(202);
    const result = await runner("claim", { repos: [repo.fullName] });
    expect(result).toMatchObject({ job: { feedback: "Cover empty input" } });
    for (const mode of ["interrupt", "next_turn", undefined]) {
      const res = await guide("Late feedback", mode);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "not_applicable" });
    }
    const d = await c.json<RunDetailResponse>("GET", path);
    expect(d.events.filter((e) => e.type === "session.guidance_sent")).toHaveLength(1);
  } finally {
    await f.close();
  }
});

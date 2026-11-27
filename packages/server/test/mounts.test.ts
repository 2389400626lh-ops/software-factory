// P2-39's two mount points: the Slack link page (P2-31) on the tailnet, behind WhoIs, and the
// factory MCP (P2-32) on loopback, ahead of the browser checks. Synthetic directory (team-app.ts).
import { describe, expect, it } from "vitest";
import { LINK_ROUTE, MCP_ROUTE } from "../src/app.ts";
import { PORT } from "./helpers.ts";
import { ALICE, soloApp, teamApp } from "./team-app.ts";

describe("the Slack link page", () => {
  it("answers a person on the tailnet with who the server authenticated, and nobody elsewhere", async () => {
    const seen: unknown[] = [];
    const t = await teamApp({
      link: async (request, caller) => {
        seen.push({ method: request.method, actor: caller.actor.id, proof: caller.proof.kind });
        return new Response("linked", {
          headers: { "content-security-policy": "default-src 'none'" },
        });
      },
    });
    const get = await t.peer(LINK_ROUTE);
    expect(get.status).toBe(200);
    expect(await get.text()).toBe("linked");
    // The handler's own policy is kept; the server's other headers are added.
    expect(get.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(get.headers.get("x-frame-options")).toBe("DENY");
    expect((await t.peer(LINK_ROUTE, { method: "POST", body: {} })).status).toBe(200);
    expect(seen).toEqual([
      { method: "GET", actor: ALICE, proof: "tailnet" },
      { method: "POST", actor: ALICE, proof: "tailnet" },
    ]);
    // The owner socket gets the web app (or its 404 page), never the link handler.
    expect((await t.owner(LINK_ROUTE)).status).toBe(404);
    expect(seen).toHaveLength(2);
    // Someone the directory doesn't know is refused before the handler.
    t.directory({
      owner: "sam.owner",
      users: [{ id: "sam.owner", status: "active", roles: ["admin"], identities: [] }],
      bindings: [],
      groups: [],
    });
    expect((await t.peer(LINK_ROUTE)).status).toBe(401);
    expect(seen).toHaveLength(2);
    t.close();
  });

  it("is the web app without the option", async () => {
    const t = await teamApp();
    expect((await t.peer(LINK_ROUTE)).status).toBe(404);
    t.close();
  });
});

describe("the factory MCP", () => {
  it("is answered on loopback without the browser's Origin, and only there", async () => {
    const calls: string[] = [];
    const mcp = async (request: Request) => {
      calls.push(`${request.method} ${new URL(request.url).pathname}`);
      return new Response(null, { status: 503 });
    };
    const solo = soloApp({ mcp });
    expect((await solo(MCP_ROUTE, "POST", { jsonrpc: "2.0" })).status).toBe(503);
    const t = await teamApp({ mcp });
    // An MCP client sends no Origin: the handler decides, not the CSRF check.
    const loopback = await t.app.fetch(
      new Request(`http://127.0.0.1:${PORT}${MCP_ROUTE}`, {
        method: "POST",
        headers: { host: `127.0.0.1:${PORT}`, "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(loopback.status).toBe(503);
    expect(loopback.headers.get("cache-control")).toBe("no-store");
    // The tailnet listener never reaches it.
    expect((await t.peer(MCP_ROUTE, { method: "POST", body: {} })).status).not.toBe(503);
    expect(calls).toEqual(["POST /mcp", "POST /mcp"]);
    t.close();
  });
});

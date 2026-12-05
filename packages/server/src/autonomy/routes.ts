import { API_PREFIX } from "@agentrail/contracts";
import type { Context, Hono } from "hono";
import { readBytes } from "../body.ts";
import type { ServerEnv } from "../team.ts";
import type { AutonomyOperator, createAutonomyControls } from "./controls.ts";

/** Mount behind the normal origin and listener authentication middleware. */
export function autonomyRoutes(
  app: Hono<ServerEnv>,
  controls: ReturnType<typeof createAutonomyControls>,
  operator: (c: Context<ServerEnv>) => Promise<AutonomyOperator | undefined>,
) {
  const base = `${API_PREFIX}/autonomy` as const;
  async function body(c: Context<ServerEnv>) {
    const bytes = await readBytes(c.req.raw, 16384);
    if (bytes)
      try {
        return JSON.parse(bytes.toString("utf8")) as unknown;
      } catch {
        return;
      }
  }
  app.post(`${base}/switch`, async (c) => {
    const r = await controls.setSwitch(await operator(c), await body(c));
    return r.ok ? c.json(r.value) : c.json(r, r.status);
  });
  app.get(`${base}/scopes/:key`, async (c) => {
    c.header("cache-control", "no-store");
    const r = await controls.status(await operator(c), c.req.param("key"));
    return r.ok ? c.json(r.value) : c.json(r, r.status);
  });
  app.post(`${base}/scopes/:key/demote`, async (c) => {
    const r = await controls.demote(await operator(c), c.req.param("key"), await body(c));
    return r.ok ? c.json({ eventId: r.value }) : c.json(r, r.status);
  });
}

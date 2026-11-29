import { TEAM_API_ROUTES } from "@agentrail/contracts";
import type { Dispatcher } from "@agentrail/workflow";
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { fields, type PreviewCaller, response, routeId } from "./review-preview-routes.ts";
import type { ServerEnv } from "./team.ts";

export function controlRoutes(
  app: Hono<ServerEnv>,
  service: Pick<Dispatcher["control"], "take" | "command" | "release" | "heartbeat" | "output">,
  caller: PreviewCaller,
) {
  const path = `${TEAM_API_ROUTES.runSession}/control` as const;
  for (const action of ["take", "commands", "heartbeat", "release"] as const) {
    app.post(action === "take" ? path : `${path}/${action}`, async (c) => {
      const who = caller(c);
      if (!who) return c.json({ error: "Authentication required." }, 403);
      const keys =
        action === "take"
          ? ["leaseId", "key"]
          : [
              "leaseId",
              "controlId",
              ...(action === "heartbeat" ? [] : ["key"]),
              ...(action === "commands"
                ? ["command"]
                : action === "release"
                  ? ["disposition"]
                  : []),
            ];
      const b = await fields(c, keys);
      if (!b || !routeId(b.leaseId) || (action !== "heartbeat" && !routeId(b.key)))
        return c.json({ error: "Invalid control request." }, 400);
      const id = c.req.param("id");
      if (action === "take" && routeId(b.key))
        return response(c, await service.take(id, who, { leaseId: b.leaseId, key: b.key }), 202);
      if (!routeId(b.controlId)) return c.json({ error: "Invalid control id." }, 400);
      const ref = { leaseId: b.leaseId, controlId: b.controlId };
      if (action === "heartbeat") return response(c, await service.heartbeat(id, who, ref), 200);
      if (!routeId(b.key)) return c.json({ error: "Invalid request key." }, 400);
      if (action === "release" && (b.disposition === "resume" || b.disposition === "submit"))
        return response(
          c,
          await service.release(id, who, { ...ref, key: b.key, disposition: b.disposition }),
          202,
        );
      if (
        action === "commands" &&
        typeof b.command === "string" &&
        b.command.trim() &&
        Buffer.byteLength(b.command) <= 4096
      )
        return response(
          c,
          await service.command(id, who, { ...ref, key: b.key, command: b.command }),
          200,
        );
      return c.json({ error: "Invalid control request." }, 400);
    });
  }
  app.get(`${path}/:controlId/output`, async (c) => {
    const who = caller(c);
    if (!who) return c.json({ error: "Authentication required." }, 403);
    const id = c.req.param("id"),
      controlId = c.req.param("controlId");
    const cursor = c.req.header("last-event-id") ?? c.req.query("after") ?? "0";
    if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))
      return c.json({ error: "Invalid output cursor." }, 400);
    let after = Number(cursor);
    let page = await service.output(id, who, controlId, after);
    if (!page.ok) return response(c, page, 200);
    c.header("cache-control", "no-store");
    return streamSSE(c, async (stream) => {
      while (!stream.aborted && page.ok) {
        for (const item of page.value) {
          await stream.writeSSE({
            id: String(item.id),
            event: item.data.op,
            data: JSON.stringify(item.data),
          });
          after = item.id;
        }
        await stream.sleep(500);
        if (!stream.aborted) page = await service.output(id, who, controlId, after);
      }
      if (!stream.aborted) await stream.writeSSE({ event: "end", data: "{}" });
    });
  });
}

export type {
  ControlCommand as RunCommand,
  ControlRef,
  ControlView,
  EndControl,
  Take,
} from "@agentrail/workflow";

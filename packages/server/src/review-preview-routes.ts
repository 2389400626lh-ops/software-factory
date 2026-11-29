import {
  type DirectoryAuthentication,
  type Principal,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import type { Dispatcher, Result, WorkerRefusal } from "@agentrail/workflow";
import type { Context, Hono } from "hono";
import { readBytes } from "./body.ts";
import { isRecord } from "./requests.ts";
import type { ServerEnv } from "./team.ts";

/** Supply the identity proved by the listener (including the solo owner). Mount behind the
 * existing Host, Origin, replica-write and team authorization middleware. */
export type PreviewCaller = (
  c: Context<ServerEnv>,
) => { actor: Principal; proof: DirectoryAuthentication } | undefined;
export const routeId = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(v);
export async function fields(c: Context, keys: string[]) {
  if (c.req.header("content-type")?.split(";")[0] !== "application/json") return;
  const bytes = await readBytes(c.req.raw, 32768);
  if (!bytes) return;
  try {
    const b: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (
      isRecord(b) &&
      Object.keys(b).length === keys.length &&
      keys.every((k) => Object.hasOwn(b, k))
    )
      return b;
  } catch {}
}
export function response<T>(c: Context, r: Result<T, WorkerRefusal>, status: 200 | 202 | 204) {
  if (!r.ok)
    return c.json(
      { ok: false, error: r.error.message },
      r.error.code === "not_allowed"
        ? 403
        : r.error.code === "invalid_report"
          ? 422
          : r.error.code === "unavailable"
            ? 503
            : 409,
    );
  return status === 204 ? c.body(null, 204) : c.json(r.value as object, status);
}
export function reviewPreviewRoutes(
  app: Hono<ServerEnv>,
  reviews: Pick<Dispatcher["reviews"], "start" | "stop">,
  caller: PreviewCaller,
) {
  const path = TEAM_API_ROUTES.runPreviews;
  app.post(path, async (c) => {
    const who = caller(c);
    if (!who) return c.json({ error: "Authentication required." }, 403);
    const b = await fields(c, ["artifactHash", "headSha", "key"]);
    if (
      !b ||
      !routeId(b.key) ||
      typeof b.artifactHash !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(b.artifactHash) ||
      typeof b.headSha !== "string" ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(b.headSha)
    )
      return c.json({ error: "Invalid review target." }, 400);
    return response(
      c,
      await reviews.start(c.req.param("id"), who, {
        key: b.key,
        artifactHash: b.artifactHash,
        headSha: b.headSha,
      }),
      202,
    );
  });
  app.delete(`${path}/:reviewId`, async (c) => {
    const who = caller(c);
    if (!who) return c.json({ error: "Authentication required." }, 403);
    return response(c, await reviews.stop(c.req.param("id"), who, c.req.param("reviewId")), 204);
  });
}
/** Extend the authenticated existing GET handler after it resolves the run. */
export async function withReviewPreviews<T>(
  existing: { previews: readonly T[] },
  runId: string,
  reviews: Pick<Dispatcher["reviews"], "listing">,
) {
  const { previews, reviews: views } = await reviews.listing(runId);
  return { ...existing, previews: [...existing.previews, ...previews], reviews: views };
}

export type { ReviewLink, ReviewTarget, ReviewView, StartReview } from "@agentrail/workflow";

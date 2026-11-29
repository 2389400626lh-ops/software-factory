import {
  type AccessAction,
  type DirectoryAuthentication,
  TEAM_API_ROUTES as routes,
  SESSION_STREAM_END,
  type SessionEvent,
  TEAM_POLICY_DRY_RUN_HEADER,
  type TeamPolicyDryRunResponse,
  type TeamPolicyPut,
  type TeamPolicyResponse,
} from "@agentrail/contracts";
import type { Handled } from "@agentrail/core";
import { PolicyError, validatePolicyPut } from "@agentrail/directory";
import { findingsReportItem } from "@agentrail/ledger";
import type { Dispatcher, TeamPolicyView } from "@agentrail/workflow";
import type { Context, Hono } from "hono";
import type { error, jsonBody } from "./app.ts";
import { type BudgetSnapshot, budgetWindows } from "./budget-windows.ts";
import { isRecord } from "./requests.ts";
import { restrictedSession } from "./restricted-access.ts";
import { withReviewPreviews } from "./review-preview-routes.ts";
import type { ReadModelSource } from "./source.ts";
import { denied, type ServerEnv } from "./team.ts";

export interface PolicyService {
  read(): Promise<TeamPolicyResponse>;
  set(
    put: TeamPolicyPut,
    actor: { kind: "user"; id: string },
    proof: DirectoryAuthentication,
  ): Promise<TeamPolicyResponse | Extract<Handled, { ok: false }>>;
}
export interface PolicyRoutesOptions {
  reviews?: Pick<Dispatcher["reviews"], "start" | "stop" | "listing">;
  control?: Pick<Dispatcher["control"], "take" | "heartbeat" | "command" | "release" | "output">;
  sandbox?: Dispatcher["control"]["sandbox"];
  sessionRestricted?: (runId: string) => Promise<boolean>;
  policy?: PolicyService;
  /** Compile the coordinator's known repository workflows against the candidate. */
  policyImpact?: (candidate: TeamPolicyView) => Promise<TeamPolicyDryRunResponse["impacts"]>;
  budgets?: () => Promise<BudgetSnapshot>;
  /** Atomically subscribes to the retained tail and live events. Closes at lease end. */
  session?: (runId: string, signal: AbortSignal) => ReadableStream<SessionEvent> | undefined;
  /** Starts an interval and returns its cancellation function. */
  heartbeat?: (tick: () => void, ms: number) => () => void;
  now?: () => number;
}
function heartbeat(tick: () => void, ms: number) {
  const timer = setInterval(tick, ms);
  return () => clearInterval(timer);
}

export const policyRoutePermissions = [
  ["GET", routes.teamPolicy, "read"],
  ["PUT", routes.teamPolicy, "team_policy.manage"],
  ["GET", routes.budgets, "read"],
  ["GET", routes.runPreviews, "read"],
  ["GET", routes.runSession, "read"],
  ["GET", routes.findingsReports, "read"],
] as const satisfies ReadonlyArray<readonly [string, string, AccessAction]>;

export function policyRoutes(
  app: Hono<ServerEnv>,
  opts: PolicyRoutesOptions = {},
  source: ReadModelSource,
  helpers: {
    error: typeof error;
    jsonBody: typeof jsonBody;
    mayRead: (c: Context<ServerEnv>) => Promise<boolean>;
    mayReadRestricted?: (c: Context<ServerEnv>) => Promise<boolean>;
    replica: boolean;
  },
) {
  const { error, jsonBody } = helpers;
  for (const [method, path, action] of policyRoutePermissions) {
    app.on(method, path, (c, next) => {
      const who = c.get("caller");
      if (path === routes.teamPolicy && !who?.snapshot) return error(c, 404, "no team policy");
      if (who && !who.view.can(who.actor, action)) return denied(c, "role_required", action);
      return next();
    });
  }
  app.get(routes.teamPolicy, async (c) => {
    if (!opts.policy) return error(c, 503, "policy unavailable");
    if (opts.policyImpact && !helpers.replica) c.header(TEAM_POLICY_DRY_RUN_HEADER, "1");
    return c.json(await opts.policy.read());
  });
  app.put(routes.teamPolicy, async (c) => {
    const who = c.get("caller");
    if (who?.actor.kind !== "user") return denied(c, "role_required", "team_policy.manage");
    if (!opts.policy) return error(c, 503, "policy unavailable");
    const parsed = await jsonBody(c, 256 * 1024);
    if (!parsed.ok) return parsed.response;
    const b = parsed.value;
    if (
      !isRecord(b) ||
      !("policy" in b) ||
      typeof b.expect !== "number" ||
      !Number.isSafeInteger(b.expect) ||
      b.expect < 0 ||
      (b.reason !== undefined && typeof b.reason !== "string")
    )
      return error(
        c,
        400,
        "expected a policy document, a nonnegative integer expect and an optional reason",
      );
    const dryRuns = c.req.queries("dryRun") ?? [];
    const [dryRun] = dryRuns;
    if (dryRuns.length > 1 || (dryRun !== undefined && dryRun !== "true" && dryRun !== "false"))
      return error(c, 400, "dryRun must be true or false");
    const put: TeamPolicyPut = {
      policy: b.policy as TeamPolicyPut["policy"],
      expect: b.expect,
      ...(b.reason === undefined ? {} : { reason: b.reason }),
    };
    try {
      if (dryRun === "true") {
        if (!opts.policyImpact) return error(c, 503, "policy preview unavailable");
        const current = await opts.policy.read();
        const digest = validatePolicyPut(put, current);
        const impacts = await opts.policyImpact({
          version: current.digest === digest ? current.version : current.version + 1,
          digest,
          policy: put.policy,
        });
        const summary = { ok: 0, raised: 0, refused: 0 };
        for (const impact of impacts) summary[impact.status]++;
        return c.json({ dryRun: true, impacts, summary } satisfies TeamPolicyDryRunResponse);
      }
      const result = await opts.policy.set(put, { kind: "user", id: who.actor.id }, who.proof);
      if ("error" in result) {
        const code = result.error;
        return c.json(
          { ok: false, code, error: `policy write refused (${code})` },
          code === "not-authority" || code === "clock-ahead" ? 503 : 409,
        );
      }
      return c.json(result);
    } catch (e) {
      if (!(e instanceof PolicyError)) throw e;
      if (e.code === "role_required") return denied(c, e.code, "team_policy.manage");
      return c.json(
        { ok: false, error: e.message, code: e.code, current: e.current, problems: e.problems },
        e.code === "stale_policy" ? 409 : 422,
      );
    }
  });
  app.get(routes.budgets, async (c) =>
    opts.budgets
      ? c.json(budgetWindows(await opts.budgets(), (opts.now ?? Date.now)()))
      : error(c, 503, "budget book unavailable"),
  );
  app.get(routes.runPreviews, async (c) => {
    const run = await source.getRun(c.req.param("id"), c.get("caller")?.actor);
    if (!run) return error(c, 404, "unknown run");
    const existing = { previews: run.run.previews ?? [] };
    return c.json(
      opts.reviews ? await withReviewPreviews(existing, c.req.param("id"), opts.reviews) : existing,
    );
  });
  app.get(routes.findingsReports, async (c) => {
    const who = c.get("caller");
    if (!source.findingsReports) return error(c, 503, "findings unavailable");
    const mine = !who || who.view.can(who.actor, "runs.act_any");
    return c.json((await source.findingsReports()).map((row) => findingsReportItem(row, { mine })));
  });
  const shutdown = new AbortController();
  app.get(routes.runSession, async (c) => {
    const id = c.req.param("id");
    if (!(await source.hasRun(id))) return error(c, 404, "unknown run");
    if (helpers.replica || !opts.session) return error(c, 404, "live sessions unavailable");
    const signal = AbortSignal.any([c.req.raw.signal, shutdown.signal]);
    if (signal.aborted) return error(c, 503, "session stream unavailable");
    const session = await restrictedSession(
      async () =>
        (await helpers.mayRead(c)) &&
        (!(await opts.sessionRestricted?.(id)) || !!(await helpers.mayReadRestricted?.(c))),
      () => opts.session?.(id, signal),
    );
    const end = `event: ${SESSION_STREAM_END}\ndata: {}\n\n`;
    const headers = {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    };
    if (!session) return new Response(end, { headers });
    const encoder = new TextEncoder();
    const comment = encoder.encode(": keepalive\n\n");
    let stop: (() => void) | undefined;
    const frames = new TransformStream<SessionEvent, Uint8Array>(
      {
        start(controller) {
          const abort = () => controller.error(signal.reason);
          if (signal.aborted) {
            abort();
            return;
          }
          signal.addEventListener("abort", abort, { once: true });
          const clearTimer = (opts.heartbeat ?? heartbeat)(() => {
            if ((controller.desiredSize ?? 0) > 0) controller.enqueue(comment);
          }, 15_000);
          stop = () => {
            clearTimer();
            signal.removeEventListener("abort", abort);
          };
        },
        async transform(event, controller) {
          if (event.runId !== id || !(await helpers.mayRead(c))) {
            controller.terminate();
            return;
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        },
        async flush(controller) {
          if ((await helpers.mayRead(c)) && !signal.aborted)
            controller.enqueue(encoder.encode(end));
        },
      },
      undefined,
      { highWaterMark: 1 },
    );
    const clear = () => stop?.();
    void session.pipeTo(frames.writable, { signal }).then(clear, clear);
    return new Response(frames.readable, { headers });
  });
  return () => shutdown.abort();
}

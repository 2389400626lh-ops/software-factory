import { randomUUID } from "node:crypto";
import {
  API_PREFIX,
  type AuthorityFence,
  type CalibrationView,
  type FactoryEvent,
  type Principal,
  type SwitchTarget,
  validateRef,
} from "@agentrail/contracts";
import type { Context, Hono } from "hono";
import type { AutonomyOperator } from "../autonomy/index.ts";
import { readBytes } from "../body.ts";
import type { resolveEscalationRef } from "../restricted-access.ts";
import type { ReadModelSource } from "../source.ts";
import { type Caller, type ServerEnv, type TeamOptions, viewerRights } from "../team.ts";
import {
  PHASE4_OPERATOR_STREAM,
  type Phase4Authority,
  type PromotionRequest,
} from "./authority.ts";
import { calibrationView, type ReplayReport, replayView, workflowEvidence } from "./views.ts";

export { createPhase4Authority, type Phase4Authority, type PromotionRequest } from "./authority.ts";
export type { ReplayReport } from "./views.ts";

type Team = Pick<AutonomyOperator, "tenantId" | "teamId">;
type Viewer = AutonomyOperator & { restricted: boolean };
type Rights = Parameters<typeof resolveEscalationRef>[1];
type OpaqueTarget = { runId: string; approvalId?: string; workItemId?: string };
type Scoped<T> = { team: Team; value: T; restricted?: boolean };
export type Phase4ViewsOptions = {
  /** Resolve live listener/session authority and current viewerRights. No caller input is trusted. */
  viewer(c: Context<ServerEnv>): Promise<Viewer | undefined>;
  team: Team;
  /** All run and journal reads come from this factory team's authorized source. */
  source: Pick<ReadModelSource, "getRun" | "restrictedRun" | "restrictedEvent"> &
    Partial<Pick<ReadModelSource, "events">>;
  authority: Phase4Authority;
  calibration?: (workflow: string, team: Team) => Promise<readonly Scoped<CalibrationView>[]>;
  replay?: (id: string, team: Team) => Promise<Scoped<ReplayReport> | undefined>;
  resolveOpaqueRef?: (ref: string, rights: Rights, team: Team) => Promise<OpaqueTarget | undefined>;
};
/** Combine the live autonomy identity with the listener's current content rights. */
export async function phase4Viewer(
  operator: AutonomyOperator | undefined,
  team: TeamOptions | undefined,
  caller: Caller | undefined,
): Promise<Viewer | undefined> {
  if (!operator) return;
  if (!team) return { ...operator, restricted: true };
  if (caller?.actor.kind !== "user" || caller.actor.id !== operator.userId) return;
  const rights = await viewerRights(team, caller);
  return rights ? { ...operator, ...rights } : undefined;
}

async function recordedCalibration(
  source: Phase4ViewsOptions["source"],
  workflow: string,
  team: Team,
) {
  if (!source.events) return [];
  const series = new Map<string, Scoped<CalibrationView>>();
  let after: import("@agentrail/contracts").EventId | undefined;
  for (;;) {
    const page = await source.events({ ...(after && { after }), limit: 500 });
    if (!page.ok) throw Error("calibration history unavailable");
    for (const event of page.events) {
      if (event.type !== "judge.calibration_recorded" || event.payload.workflow !== workflow)
        continue;
      const value = event.payload;
      const key = JSON.stringify([value.rubricVersion, value.model, value.threshold, value.cohort]);
      series.set(key, { team, value, restricted: source.restrictedEvent?.(event) === true });
    }
    const next = page.events.at(-1)?.id;
    if (!next || next === after || page.events.length < 500) return [...series.values()];
    after = next;
  }
}

const prefix = `${API_PREFIX}/operator` as const;
const sameTeam = (a: Team, b: Team) => a.teamId === b.teamId && a.tenantId === b.tenantId;
const operates = (v: Viewer) =>
  v.factoryOperator || v.roles.some((r) => r === "admin" || r === "maintainer");
const administers = (v: Viewer) => v.roles.includes("admin");
const refuses = (c: Context<ServerEnv>, status: 400 | 401 | 403 | 404 | 409 | 503, error: string) =>
  c.json({ ok: false, error }, status);
const asPrincipal = (v: Viewer): Principal => ({
  kind: "user",
  id: v.userId,
  displayName: v.userId,
});
const fields = (body: unknown) =>
  typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};

async function json(c: Context<ServerEnv>): Promise<unknown> {
  try {
    const bytes = await readBytes(c.req.raw, 16384);
    return bytes ? JSON.parse(bytes.toString("utf8")) : undefined;
  } catch {
    return undefined;
  }
}

/** Mount behind listener authentication and origin middleware, ahead of the API catch-all. */
export function mountPhase4Views(app: Hono<ServerEnv>, deps: Phase4ViewsOptions) {
  const { source, authority } = deps;
  const viewer = async (c: Context<ServerEnv>) => {
    const v = await deps.viewer(c);
    return v?.userId && sameTeam(v, deps.team) ? v : undefined;
  };
  type Handler = (c: Context<ServerEnv>, v: Viewer, input: unknown) => Promise<Response>;
  function route(method: "GET" | "POST", path: string, handler: Handler) {
    app.on(method, `${prefix}${path}`, async (c) => {
      c.header("cache-control", "no-store");
      try {
        const input = method === "POST" ? await json(c) : undefined;
        const v = await deps.viewer(c);
        if (!v?.userId) return refuses(c, 401, "unauthenticated");
        if (!sameTeam(v, deps.team)) return refuses(c, 403, "cross_team");
        const response = await handler(c, v, input);
        if (method === "GET" && response.ok) {
          const current = await viewer(c);
          if (!current || current.userId !== v.userId) return refuses(c, 401, "unauthenticated");
          if (
            (v.restricted && !current.restricted) ||
            (operates(v) && !operates(current)) ||
            (administers(v) && !administers(current)) ||
            (v.factoryOperator && !current.factoryOperator)
          )
            return refuses(c, 403, "role_required");
        }
        return response;
      } catch {
        return refuses(c, 503, "authority_unavailable");
      }
    });
  }

  const scope = (c: Context<ServerEnv>, v: Viewer) => {
    const key = c.req.param("key") ?? "";
    const policy = authority.policy(key);
    if (!policy) return refuses(c, 404, "unknown_scope");
    if (!sameTeam(v, policy.scope)) return refuses(c, 403, "cross_team");
    if (policy.workflow.startsWith("sre.") && !v.restricted) return refuses(c, 403, "restricted");
    const digest = c.req.query("policyDigest");
    if (digest !== undefined && digest !== policy.scope.policyDigest)
      return refuses(c, 409, "stale_policy");
    return { key, policy };
  };
  const restrictedRun = async (id: string, run: Awaited<ReturnType<typeof source.getRun>>) =>
    !!(await source.restrictedRun?.(id)) ||
    !!run?.run.workflow.name.startsWith("sre.") ||
    !!run?.events.some((event) => source.restrictedEvent?.(event));

  route("GET", "", async (c, v) =>
    c.json({
      operator: !!operates(v),
      canControl: administers(v),
      canControlFactory: administers(v) && !!v.factoryOperator,
      canReadRestricted: v.restricted,
      ...(administers(v) && v.factoryOperator && { factorySwitch: await authority.globalSwitch() }),
      scopes: operates(v)
        ? authority.keys.flatMap((key) => {
            const p = authority.policy(key);
            return p && sameTeam(v, p.scope) && (v.restricted || !p.workflow.startsWith("sre."))
              ? [{ key, workflow: p.workflow, action: p.scope.action, riskTier: p.scope.riskTier }]
              : [];
          })
        : [],
    }),
  );

  route("GET", "/evidence/:id", async (c, v) => {
    const id = c.req.param("id") ?? "";
    if (!v.restricted && (await source.restrictedRun?.(id))) return refuses(c, 403, "restricted");
    const run = await source.getRun(id, asPrincipal(v));
    if (!run) return refuses(c, 404, "unknown_run");
    const restricted = await restrictedRun(id, run);
    if (restricted && !v.restricted) return refuses(c, 403, "restricted");
    return c.json(workflowEvidence(run, restricted));
  });

  const autonomy =
    (history: boolean): Handler =>
    async (c, v) => {
      if (!operates(v)) return refuses(c, 403, "role_required");
      const target = scope(c, v);
      if (target instanceof Response) return target;
      const data = await authority.read(target.key, history);
      if (!data) return refuses(c, 503, "authority_unavailable");
      return c.json(data.status);
    };
  route("GET", "/autonomy/:key", autonomy(true));
  route("GET", "/autonomy/:key/eligibility", autonomy(false));

  route("POST", "/autonomy/:key/demote", async (c, v, input) => {
    if (!administers(v)) return refuses(c, 403, "role_required");
    const target = scope(c, v);
    if (target instanceof Response) return target;
    const digest = fields(fields(input).expectedFence).policyDigest;
    if (typeof digest === "string" && digest !== target.policy.scope.policyDigest)
      return refuses(c, 409, "stale_policy");
    const result = await authority.controls.demote(v, target.key, input);
    return result.ok ? c.json({ eventId: result.value }) : refuses(c, result.status, result.error);
  });

  route("POST", "/autonomy/:key/promote", async (c, v, input) => {
    if (!administers(v)) return refuses(c, 403, "role_required");
    const target = scope(c, v);
    if (target instanceof Response) return target;
    const { expectedFence, cohortDigest, mode } = fields(input);
    const fence = validateRef<AuthorityFence>(
      "events.schema.json#/$defs/AuthorityFence",
      expectedFence,
    );
    if (
      !fence.ok ||
      fence.value.scopeKey !== target.key ||
      typeof cohortDigest !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(cohortDigest) ||
      (mode !== "shadow" && mode !== "auto")
    )
      return refuses(c, 400, "invalid_promotion");
    if (fence.value.policyDigest !== target.policy.scope.policyDigest)
      return refuses(c, 409, "stale_policy");
    const request: PromotionRequest = { expectedFence: fence.value, cohortDigest, mode };
    const eventId = await authority.commit({
      key: `promotion:${randomUUID()}`,
      stream: PHASE4_OPERATOR_STREAM,
      actor: { kind: "system", component: "autonomy" },
      correlationId: v.userId,
      body: { kind: "promote", ...request },
    });
    return eventId ? c.json({ eventId }) : refuses(c, 409, "promotion_not_eligible_or_stale");
  });

  route("POST", "/switch", async (c, v, input) => {
    const target = fields(fields(input).target) as Partial<SwitchTarget>;
    if (
      target.kind === "workflow" &&
      typeof target.workflow === "string" &&
      target.workflow.startsWith("sre.") &&
      !v.restricted
    )
      return refuses(c, 403, "restricted");
    const current = await viewer(c);
    if (!current || current.userId !== v.userId) return refuses(c, 401, "unauthenticated");
    if (
      target.kind === "workflow" &&
      typeof target.workflow === "string" &&
      target.workflow.startsWith("sre.") &&
      !current.restricted
    )
      return refuses(c, 403, "restricted");
    if (!administers(current) || (target.kind === "global" && !current.factoryOperator))
      return refuses(c, 403, "role_required");
    const result = await authority.controls.setSwitch(current, input);
    return result.ok ? c.json(result.value) : refuses(c, result.status, result.error);
  });

  route("GET", "/audit/:key", async (c, v) => {
    if (!operates(v)) return refuses(c, 403, "role_required");
    const target = scope(c, v);
    if (target instanceof Response) return target;
    const data = await authority.read(target.key, false);
    if (!data) return refuses(c, 503, "authority_unavailable");
    const visible = await Promise.all(
      data.audits.map(async (audit) => {
        if (v.restricted) return audit;
        const run = await source.getRun(audit.runId, asPrincipal(v));
        return run && !(await restrictedRun(audit.runId, run)) ? audit : undefined;
      }),
    );
    return c.json({ entries: visible.filter((audit) => audit !== undefined) });
  });

  route("POST", "/audit/:key/decide", async (c, v, input) => {
    if (!v.roles.some((role) => role === "maintainer" || role === "admin"))
      return refuses(c, 403, "role_required");
    const target = scope(c, v);
    if (target instanceof Response) return target;
    const { auditId, outcome, reason, policyDigest } = fields(input);
    if (
      typeof auditId !== "string" ||
      (outcome !== "pass" && outcome !== "fail") ||
      typeof reason !== "string" ||
      !reason.trim() ||
      typeof policyDigest !== "string"
    )
      return refuses(c, 400, "invalid_audit_decision");
    if (policyDigest !== target.policy.scope.policyDigest) return refuses(c, 409, "stale_policy");
    const data = await authority.read(target.key, false);
    const audit = data?.audits.find((a) => a.auditId === auditId);
    if (!audit) return refuses(c, 404, "unknown_audit");
    const run = await source.getRun(audit.runId, asPrincipal(v));
    if (!run) return refuses(c, 404, "unknown_audit");
    if (!v.restricted && (await restrictedRun(audit.runId, run)))
      return refuses(c, 403, "restricted");
    const event = run.events.find(
      (e): e is Extract<FactoryEvent, { type: "effect.requested" }> =>
        e.type === "effect.requested" &&
        e.payload.runId === audit.runId &&
        e.payload.idempotencyKey === audit.idempotencyKey &&
        e.payload.artifactHash === audit.artifactHash &&
        e.payload.effect === audit.effect,
    );
    if (!event) return refuses(c, 409, "missing_audit_evidence");
    const current = await viewer(c);
    if (!current) return refuses(c, 401, "unauthenticated");
    if (
      !current.roles.some((role) => role === "maintainer" || role === "admin") ||
      (!current.restricted && (await restrictedRun(audit.runId, run)))
    )
      return refuses(c, 403, "role_required");
    const eventId = await authority.commit({
      key: `audit:${randomUUID()}`,
      stream: PHASE4_OPERATOR_STREAM,
      actor: { kind: "user", id: current.userId },
      body: {
        kind: "audit",
        scopeKey: target.key,
        policyDigest,
        auditId,
        outcome,
        reason: reason.trim(),
        stage: event.payload.stage,
      },
    });
    return eventId ? c.json({ eventId }) : refuses(c, 409, "stale_audit");
  });

  route("GET", "/calibration/:workflow", async (c, v) => {
    if (!operates(v)) return refuses(c, 403, "role_required");
    const workflow = c.req.param("workflow") ?? "";
    if (workflow.startsWith("sre.") && !v.restricted) return refuses(c, 403, "restricted");
    const rows = deps.calibration
      ? await deps.calibration(workflow, deps.team)
      : await recordedCalibration(source, workflow, deps.team);
    const series = rows
      .filter(
        (r) =>
          sameTeam(r.team, v) && (v.restricted || !r.restricted) && r.value.workflow === workflow,
      )
      .map((r) => calibrationView(r.value));
    return c.json({
      status: series.some((s) => s.status === "available") ? "available" : "insufficient_data",
      series,
    });
  });

  route("GET", "/replay/:id", async (c, v) => {
    if (!operates(v)) return refuses(c, 403, "role_required");
    const report = await deps.replay?.(c.req.param("id") ?? "", deps.team);
    if (!report) return c.json({ status: "insufficient_data" });
    if (!sameTeam(report.team, v)) return refuses(c, 404, "unknown_replay");
    if (report.restricted && !v.restricted) return refuses(c, 403, "restricted");
    return c.json(replayView(report.value));
  });

  route("GET", "/opaque-refs/:ref", async (c, v) => {
    if (!v.restricted) return refuses(c, 403, "restricted");
    const ref = c.req.param("ref") ?? "";
    if (!/^sha256:[0-9a-f]{64}$/.test(ref)) return refuses(c, 404, "unknown_ref");
    const rights: Rights = async () => {
      const current = await viewer(c);
      return {
        read: current?.userId === v.userId,
        restricted: current?.userId === v.userId && current.restricted,
      };
    };
    const value = await deps.resolveOpaqueRef?.(ref, rights, deps.team);
    if (!(await rights()).restricted) return refuses(c, 403, "restricted");
    if (!value || !(await source.getRun(value.runId, asPrincipal(v))))
      return refuses(c, 404, "unknown_ref");
    if (!(await rights()).restricted) return refuses(c, 403, "restricted");
    const { runId, approvalId, workItemId } = value;
    return c.json({ runId, approvalId, workItemId });
  });
}

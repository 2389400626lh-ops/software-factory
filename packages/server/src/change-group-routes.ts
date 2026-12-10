import type { ChangeGroupManifest, createChangeGroupCoordinator } from "@agentrail/change-groups";
import type {
  AccessAction,
  DirectoryAuthentication,
  Principal,
  RiskTier,
} from "@agentrail/contracts";
import type { Context, Hono } from "hono";
import type { error, jsonBody } from "./app.ts";
import { isRecord } from "./requests.ts";
import type { ServerEnv } from "./team.ts";

export const CHANGE_GROUP_PATH = "/api/v0/change-groups";
export type ChangeGroupRoutesOptions = {
  coordinator: ReturnType<typeof createChangeGroupCoordinator>;
};
type Authenticated = { actor: Principal; proof: DirectoryAuthentication };

function statusFor(error: string) {
  if (error === "unknown_group" || error === "unknown_run_change") return 404;
  if (error === "run_lookup_unavailable") return 503;
  if (["placement_denied", "actor_ineligible", "approval_required", "forbidden"].includes(error))
    return 403;
  if (error.startsWith("invalid_") || error === "atomic_unsupported") return 400;
  return 409;
}

function respond<T>(result: { ok: true; value: T } | { ok: false; error: string }, status = 200) {
  return Response.json(result, { status: result.ok ? status : statusFor(result.error) });
}

function tier(value: unknown): RiskTier | undefined {
  if (value === "low" || value === "medium" || value === "high") return value;
}

export function changeGroupRoutes(
  app: Hono<ServerEnv>,
  { coordinator }: ChangeGroupRoutesOptions,
  deps: {
    error: typeof error;
    jsonBody: typeof jsonBody;
    authorize(c: Context<ServerEnv>, action: AccessAction): Promise<Authenticated | undefined>;
  },
) {
  const group = CHANGE_GROUP_PATH + "/:id";
  app.get(CHANGE_GROUP_PATH, async (c) =>
    (await deps.authorize(c, "read"))
      ? respond(await coordinator.list())
      : deps.error(c, 403, "Insufficient role"),
  );
  app.get(group, async (c) =>
    (await deps.authorize(c, "read"))
      ? respond(await coordinator.get(c.req.param("id") ?? ""))
      : deps.error(c, 403, "Insufficient role"),
  );

  const post = (
    path: string,
    action: AccessAction,
    handle: (
      c: Context<ServerEnv>,
      b: Record<string, unknown>,
      by: Authenticated,
    ) => Promise<Response>,
  ) => {
    app.post(path, async (c) => {
      const parsed = await deps.jsonBody(c);
      if (!parsed.ok) return parsed.response;
      const by = await deps.authorize(c, action);
      if (by?.actor.kind !== "user") return deps.error(c, 403, "Insufficient role");
      if (!isRecord(parsed.value)) return deps.error(c, 400, "Expected a JSON object");
      return handle(c, parsed.value, by);
    });
  };

  post(CHANGE_GROUP_PATH, "runs.act_any", async (c, body) => {
    if (body.runs !== undefined) return respond(await coordinator.submitRuns(body), 201);
    if (!isRecord(body.manifest)) return deps.error(c, 400, "Manifest required");
    const manifest = { ...body.manifest, ...coordinator.scope } as unknown as ChangeGroupManifest;
    return respond(await coordinator.submit(manifest), 201);
  });
  post(group + "/approve", "approvals.decide", async (c, b, by) => {
    const riskTier = tier(b.riskTier);
    if (typeof b.repoId !== "string" || typeof b.manifestDigest !== "string" || !riskTier)
      return deps.error(c, 400, "manifestDigest, repoId and riskTier required");
    return respond(
      await coordinator.approveGroup(c.req.param("id")!, {
        ...by,
        channel: "web",
        repoId: b.repoId,
        manifestDigest: b.manifestDigest,
        riskTier,
      }),
    );
  });
  post(group + "/apply", "runs.act_any", async (c) => {
    const result = await coordinator.resume(c.req.param("id")!);
    return result.ok && result.value.state === "awaiting_approval"
      ? respond({ ok: false, error: "approval_required" })
      : respond(result);
  });
  post(group + "/decision", "directory.manage", async (c, b, by) => {
    if (typeof b.partialDigest !== "string" || (b.choice !== "stop" && b.choice !== "compensate"))
      return deps.error(c, 400, "partialDigest and choice (stop or compensate) required");
    return respond(
      await coordinator.recordPartialDecision(c.req.param("id")!, b.partialDigest, b.choice, by),
    );
  });
  post(group + "/reverts", "directory.manage", async (c) =>
    respond(await coordinator.openRevertRuns(c.req.param("id")!)),
  );
  post(group + "/reverts/approve", "approvals.decide", async (c, b, by) => {
    const riskTier = tier(b.riskTier);
    if (
      typeof b.repoId !== "string" ||
      typeof b.revertArtifactHash !== "string" ||
      typeof b.currentLiveHeadSha !== "string" ||
      !riskTier
    )
      return deps.error(
        c,
        400,
        "repoId, revertArtifactHash, currentLiveHeadSha and riskTier required",
      );
    return respond(
      await coordinator.approveRevert(c.req.param("id")!, {
        ...by,
        groupId: c.req.param("id")!,
        channel: "web",
        repoId: b.repoId,
        revertArtifactHash: b.revertArtifactHash,
        currentLiveHeadSha: b.currentLiveHeadSha,
        riskTier,
      }),
    );
  });
  post(group + "/reverts/execute", "directory.manage", async (c) =>
    respond(await coordinator.executeCompensation(c.req.param("id")!)),
  );
}

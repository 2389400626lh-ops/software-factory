/**
 * Phase 5 Wave 2 (P5-I2) hosted governance & enterprise entry-point wiring:
 * - Jira webhook intake + return status bridge (`@agentrail/intake`)
 * - Microsoft Teams Bot Framework approval callbacks (`@agentrail/teams`)
 * - Delegated MCP authorization via ID-JAG (`@agentrail/broker`)
 * - Live model withdrawal & proxy/worker reconciliation (`@agentrail/workflow`, `@agentrail/model-proxy`)
 * - Native macOS/Windows runner provider registration & pre-claim admission (`@agentrail/runner-native`)
 * - SCIM deprovision-at-use enforcement for peer device keys & owner MCP holds (P5-R1r H3)
 */

import type { DelegatedUse } from "@agentrail/broker";
import type { createJiraBridge, JiraBridgeOptions, JiraRunTransition } from "@agentrail/intake";
import type { NativeClaimRequest, NativeProvider } from "@agentrail/runner-native";
import type { AutonomyOperator } from "@agentrail/server";
import { readBytes } from "@agentrail/server/body";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import type { TeamsCallbackResult } from "@agentrail/teams";
import {
  type createModelWithdrawal,
  type ModelId,
  reconcileWithdrawals,
} from "@agentrail/workflow";
import { fail, type Role, type Workspace } from "./model.ts";
import type { HostedDirectory } from "./scim.ts";

export type HostedJiraBridge = ReturnType<typeof createJiraBridge>;
export type HostedModelWithdrawal = ReturnType<typeof createModelWithdrawal>;

export type HostedTeamsHandler = {
  handle(authorization: string | undefined, body: unknown): Promise<TeamsCallbackResult>;
};

export type HostedIdJagBroker<I = unknown, O = unknown> = {
  use(
    context: DelegatedUse,
    input: I,
  ): Promise<{ ok: true; value: O } | { ok: false; error: "delegated_access_denied" }>;
  revokeLease?(runId: string, leaseId: string): void;
  revoke?(): void;
};

export type HostedWithdrawalRuntime = {
  store: Pick<EventStore, "transaction">;
  withdrawal: HostedModelWithdrawal;
  reconcile?: {
    revokeGrants(runId: string): Promise<void>;
    terminateWorker(runId: string): Promise<void>;
    settle(tx: StoreTransaction, runId: string): Promise<void>;
  };
  factoryOperator?: (userId: string) => boolean | Promise<boolean>;
};

export type PeerDeviceRegistry = {
  authenticate(keyId: string, workspaceId: string): Promise<{ userId: string } | undefined>;
};

export type OwnerMcpHoldRegistry = {
  claim(
    workspaceId: string,
    ownerUserId: string,
    holdId: string,
  ): Promise<{ ok: true; holdId: string } | { ok: false; code: string }>;
  releaseOwner(ownerUserId: string): void;
};

export interface HostedGovernanceOptions {
  /** Registered Jira bridges keyed by connection ID. */
  jira?: Readonly<Record<string, HostedJiraBridge>>;
  /** Registered Microsoft Teams approval callback handler. */
  teams?: HostedTeamsHandler;
  /** Registered ID-JAG delegated MCP brokers keyed by connection ID. */
  idJag?: Readonly<Record<string, HostedIdJagBroker>>;
  /** Live model withdrawal authority & reconciliation hooks (reuses P4-01/P4-10b fence). */
  modelWithdrawal?: HostedWithdrawalRuntime;
  /** Qualified native macOS/Windows runner providers keyed by provider ID. */
  nativeProviders?: Readonly<Record<string, NativeProvider>>;
  /** Peer device key authentication checked against live SCIM directory (P5-R1r H3). */
  peerDevices?: PeerDeviceRegistry;
  /** Owner MCP worker holds checked & released on SCIM deprovision (P5-R1r H3). */
  ownerMcpHolds?: OwnerMcpHoldRegistry;
}

const JIRA_HOOK_RE = /^\/api\/hosted\/integrations\/jira\/([a-zA-Z0-9._-]+)\/webhook$/;
const TEAMS_CALLBACK_PATH = "/api/hosted/integrations/teams/callback";

export function isGovernanceExternalRoute(method: string, path: string): boolean {
  return method === "POST" && (JIRA_HOOK_RE.test(path) || path === TEAMS_CALLBACK_PATH);
}

/** Handle cryptographically authenticated external governance routes (Jira webhook, Teams callback). */
export async function handleGovernanceExternal(
  options: HostedGovernanceOptions | undefined,
  req: Request,
  path: string,
): Promise<Response | undefined> {
  if (!options) return undefined;
  if (req.method !== "POST") return undefined;

  const jiraMatch = JIRA_HOOK_RE.exec(path);
  if (jiraMatch) {
    const connectionId = jiraMatch[1]!;
    const bridge = options.jira?.[connectionId];
    if (!bridge) fail(404, "Unknown Jira connection");
    const rawBody = await readBytes(req, 1024 * 1024);
    if (!rawBody) fail(413, "Webhook too large");
    const result = await bridge.receive(
      { method: req.method, url: new URL(req.url), headers: req.headers, body: rawBody },
      req.signal,
    );
    if (!result.ok) {
      const status =
        result.code === "bad_signature" || result.code === "missing_signature"
          ? 401
          : result.code === "scope_mismatch"
            ? 403
            : result.code === "unavailable"
              ? 503
              : 400;
      return Response.json(result, { status });
    }
    return Response.json(result, { status: 202 });
  }

  if (path === TEAMS_CALLBACK_PATH) {
    if (!options.teams) fail(404, "Teams integration disabled");
    const raw = await readBytes(req, 256 * 1024);
    if (!raw) fail(413, "Activity too large");
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      fail(400, "Invalid JSON activity");
    }
    const result = await options.teams.handle(
      req.headers.get("authorization") ?? undefined,
      parsed,
    );
    if (result.kind === "unauthenticated") return Response.json(result, { status: 401 });
    if (result.kind === "invalid_activity") return Response.json(result, { status: 400 });
    if (result.kind === "refused") return Response.json(result, { status: 403 });
    return Response.json(result, { status: 200 });
  }

  return undefined;
}

/** Handle authenticated workspace governance routes under `/api/hosted/workspaces/:id/governance/...`. */
export async function handleWorkspaceGovernance(
  options: HostedGovernanceOptions | undefined,
  w: Workspace,
  userId: string,
  role: Role,
  segments: readonly string[],
  method: string,
  b: Record<string, unknown>,
  directory: HostedDirectory | undefined,
  signal: AbortSignal,
): Promise<Response> {
  if (!options) fail(404, "Governance routes not configured");
  if (method !== "POST") fail(405, "Unsupported method");

  // Re-verify live SCIM directory status before every governance operation.
  if (directory && !directory.active(userId)) fail(401, "Account revoked");

  const [section, sub, action] = segments;

  if (section === "jira" && sub && action === "transition") {
    if (!["owner", "admin", "maintainer"].includes(role)) fail(403, "Insufficient role");
    const bridge = options.jira?.[sub];
    if (!bridge) fail(404, "Unknown Jira connection");
    const result = await bridge.transition(b as unknown as JiraRunTransition, signal);
    return Response.json(result, { status: result.ok ? 200 : 409 });
  }

  if (section === "mcp" && sub === "authorize") {
    const connectionId = typeof b.connectionId === "string" ? b.connectionId : "";
    const broker = options.idJag?.[connectionId];
    if (!broker) fail(404, "Unknown MCP ID-JAG connection");
    const context = b.context as DelegatedUse | undefined;
    if (!context || context.userId !== userId)
      fail(403, "Delegated MCP call must match authenticated caller");
    const result = await broker.use(context, b.input);
    if (!result.ok) return Response.json(result, { status: 403 });
    return Response.json(result, { status: 200 });
  }

  if (section === "model-withdrawal") {
    const runtime = options.modelWithdrawal;
    if (!runtime) fail(404, "Model withdrawal not configured");
    if (!["owner", "admin"].includes(role)) fail(403, "Admin role required");
    const isFactoryOp = runtime.factoryOperator
      ? Boolean(await runtime.factoryOperator(userId))
      : role === "owner";
    const operator: AutonomyOperator = {
      userId,
      roles: ["admin"],
      tenantId: w.tenantId,
      teamId: w.id,
      factoryOperator: isFactoryOp,
    };
    const isLift = sub === "lift";
    const cmd = {
      target: b.target as Parameters<HostedModelWithdrawal["withdraw"]>[2]["target"],
      reason: typeof b.reason === "string" ? b.reason : "",
      expectedGeneration: typeof b.expectedGeneration === "number" ? b.expectedGeneration : -1,
      model: b.model as ModelId,
    };
    const outcome = await runtime.store.transaction((tx) =>
      isLift
        ? runtime.withdrawal.liftPolicy(tx, operator, cmd)
        : runtime.withdrawal.withdraw(tx, operator, cmd),
    );
    if (!outcome.ok) {
      const status =
        outcome.error === "forbidden" ? 403 : outcome.error === "stale_or_unchanged" ? 409 : 400;
      return Response.json(outcome, { status });
    }
    if (!isLift && runtime.reconcile && outcome.runIds.length > 0) {
      const rec = runtime.reconcile;
      await reconcileWithdrawals(
        runtime.withdrawal,
        runtime.store,
        async (runId) => {
          await rec.revokeGrants(runId);
          await rec.terminateWorker(runId);
        },
        rec.settle,
        outcome.runIds,
      );
    }
    return Response.json(outcome, { status: 200 });
  }

  if (section === "native-runners" && sub === "admit") {
    if (!["owner", "admin", "maintainer"].includes(role)) fail(403, "Insufficient role");
    const providerId = typeof b.providerId === "string" ? b.providerId : "";
    const provider = options.nativeProviders?.[providerId];
    if (!provider) fail(404, "Unknown native runner provider");
    const claim = b.claim as NativeClaimRequest | undefined;
    if (!claim || claim.tenantId !== w.tenantId)
      fail(403, "Native runner claim must match workspace tenant");
    try {
      const reservation = await provider.reserve(claim);
      await reservation.release();
      return Response.json(
        {
          ok: true,
          providerId,
          os: provider.placement.os,
          arch: provider.placement.arch,
          isolation: provider.placement.isolation,
        },
        { status: 200 },
      );
    } catch (error) {
      return Response.json(
        {
          ok: false,
          error: error instanceof Error ? error.message : "Native runner admission refused",
        },
        { status: 403 },
      );
    }
  }

  if (section === "peer-auth" && options.peerDevices) {
    const keyId = typeof b.keyId === "string" ? b.keyId : "";
    const peer = await options.peerDevices.authenticate(keyId, w.id);
    if (!peer || (directory && !directory.active(peer.userId)))
      return Response.json({ ok: false, error: "peer_key_revoked" }, { status: 401 });
    return Response.json({ ok: true, userId: peer.userId }, { status: 200 });
  }

  if (section === "mcp-holds" && sub === "claim" && options.ownerMcpHolds) {
    const ownerUserId = typeof b.ownerUserId === "string" ? b.ownerUserId : userId;
    const holdId = typeof b.holdId === "string" ? b.holdId : "";
    if (directory && !directory.active(ownerUserId)) {
      options.ownerMcpHolds.releaseOwner(ownerUserId);
      return Response.json({ ok: false, code: "owner_revoked" }, { status: 403 });
    }
    const result = await options.ownerMcpHolds.claim(w.id, ownerUserId, holdId);
    return Response.json(result, { status: result.ok ? 200 : 409 });
  }

  fail(404, "Unknown governance route");
}

export type { JiraBridgeOptions };

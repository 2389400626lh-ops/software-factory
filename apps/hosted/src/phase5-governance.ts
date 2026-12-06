/**
 * Phase 5 Wave 2 (P5-I2) hosted governance & enterprise entry-point wiring:
 * - Jira webhook intake + return status bridge (`@agentrail/intake`)
 * - Microsoft Teams Bot Framework approval callbacks (`@agentrail/teams`)
 * - Delegated MCP authorization via ID-JAG (`@agentrail/broker`)
 * - Live model withdrawal & proxy/worker reconciliation (`@agentrail/workflow`, `@agentrail/model-proxy`)
 * - Native macOS/Windows runner provider registration & pre-claim admission (`@agentrail/runner-native`)
 * - SCIM deprovision-at-use enforcement for peer device keys & owner MCP holds (P5-R1r H3)
 */

import { verifyRunToken } from "@agentrail/broker";
import type { DelegatedUse } from "@agentrail/broker/id-jag";
import type { Principal } from "@agentrail/contracts";
import { directoryView } from "@agentrail/directory";
import { createJiraBridge, type JiraBridgeOptions } from "@agentrail/intake";
import type { NativeClaimRequest, NativeProvider } from "@agentrail/runner-native";
import type { AutonomyOperator } from "@agentrail/server";
import { readBytes } from "@agentrail/server/body";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import {
  createTeamsApprovalCallbacks,
  type TeamsApprovalOptions,
  type TeamsCallbackResult,
} from "@agentrail/teams";
import {
  type createModelWithdrawal,
  type ModelId,
  reconcileWithdrawals,
} from "@agentrail/workflow";
import type { coordinator } from "./coordinator.ts";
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
  withdrawal: HostedModelWithdrawal;
  models(workspace: Workspace, workflow: string, provider: string): readonly ModelId[];
  reconcile: {
    revokeGrants(runId: string): Promise<void>;
    terminateWorker(runId: string): Promise<void>;
  };
  factoryOperator?: (userId: string) => boolean | Promise<boolean>;
};
type Scope = Pick<Workspace, "tenantId" | "teamId">;
type Worker = ReturnType<typeof coordinator>;
type WorkspaceRuntime = {
  worker: Worker;
  proxy: ReturnType<typeof import("@agentrail/model-proxy").createWithdrawalProxy> | undefined;
  workspace: () => Promise<Workspace>;
  directory: HostedDirectory | undefined;
  sync: () => Promise<void>;
};
type JiraConnection = Scope & { bridge: HostedJiraBridge };
type JagConnection = Scope & { cellId: string; resource: string; broker: HostedIdJagBroker };
export function createHostedJiraAdapter(
  scope: Scope,
  connectionId: string,
  requester: Principal,
  resolve: () => Promise<WorkspaceRuntime>,
  options: Omit<JiraBridgeOptions, "submit">,
): JiraConnection {
  return {
    ...scope,
    bridge: createJiraBridge({
      ...options,
      async submit(item) {
        const rt = await resolve();
        if (!matches(scope, await rt.workspace())) throw Error("Jira workspace mismatch");
        await rt.worker.submitJira(connectionId, item, requester);
      },
    }),
  };
}
function matches(connection: Scope | undefined, w: Scope) {
  return connection?.tenantId === w.tenantId && connection.teamId === w.teamId;
}
type SwitchCommand = Parameters<HostedModelWithdrawal["withdraw"]>[2];
type SwitchChange = { operator: AutonomyOperator; cmd: SwitchCommand; lift: boolean };
const globalKey = "hosted/global-model-policy";
function change(
  authority: HostedModelWithdrawal,
  tx: StoreTransaction,
  { operator, cmd, lift }: SwitchChange,
) {
  return lift ? authority.liftPolicy(tx, operator, cmd) : authority.withdraw(tx, operator, cmd);
}
/** Replay global policy in order under the same workspace lock used by admissions and claims. */
export function globalPolicyStore(
  store: EventStore,
  catalog: EventStore,
  authority: HostedModelWithdrawal,
): EventStore {
  return {
    close: () => store.close(),
    transaction: (work) =>
      store.transaction(async (tx) => {
        const changes: SwitchChange[] = JSON.parse(
          (await catalog.transaction((t) => t.get("checkpoint", globalKey))) ?? "[]",
        );
        const offset = Number((await tx.get("checkpoint", globalKey)) ?? 0);
        for (const entry of changes.slice(offset)) {
          if (!(await change(authority, tx, entry)).ok)
            throw Error("Global policy replication failed");
        }
        if (offset !== changes.length)
          await tx.put("checkpoint", globalKey, String(changes.length));
        return work(tx);
      }),
  };
}
export async function reconcileHosted(runtime: HostedWithdrawalRuntime, rt: WorkspaceRuntime) {
  const results = await reconcileWithdrawals(
    runtime.withdrawal,
    rt.worker.store,
    async (runId) => {
      if (!rt.proxy) throw Error("Missing withdrawal proxy");
      await rt.proxy.revoke(runId);
    },
    rt.worker.settleWithdrawal,
  );
  await rt.sync();
  return results;
}
export interface HostedGovernanceOptions {
  factoryOperator?: HostedWithdrawalRuntime["factoryOperator"];
  /** Registered Jira bridges keyed by connection ID. */
  jira?: Readonly<Record<string, JiraConnection>>;
  /** Registered Microsoft Teams approval callback handler. */
  teams?: HostedTeamsHandler;
  /** Registered ID-JAG delegated MCP brokers keyed by connection ID. */
  idJag?: Readonly<Record<string, JagConnection>>;
  /** Live model withdrawal authority & reconciliation hooks (reuses P4-01/P4-10b fence). */
  modelWithdrawal?: HostedWithdrawalRuntime;
  /** Qualified native macOS/Windows runner providers keyed by provider ID. */
  nativeProviders?: Readonly<Record<string, NativeProvider>>;
  runTokenVerifier?: Omit<Parameters<typeof verifyRunToken>[1], "now">;
  nativeProviderFor?: (w: Workspace) => string;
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
    const bridge = options.jira?.[connectionId]?.bridge;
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
  rt: WorkspaceRuntime,
  catalog: EventStore,
  workspaces: () => Promise<WorkspaceRuntime[]>,
): Promise<Response> {
  if (!options) fail(404, "Governance routes not configured");
  if (method !== "POST") fail(405, "Unsupported method");

  // Re-verify live SCIM directory status before every governance operation.
  if (directory && !directory.active(userId)) fail(401, "Account revoked");

  const [section, sub, action] = segments;

  if (section === "jira" && sub && action === "transition") {
    if (!["owner", "admin", "maintainer"].includes(role)) fail(403, "Insufficient role");
    const connection = options.jira?.[sub];
    if (!connection || !matches(connection, w)) fail(404, "Unknown Jira connection");
    if (typeof b.runId !== "string" || Object.keys(b).length !== 1) fail(400, "Expected runId");
    const runId = b.runId;
    const transition = await rt.worker.store.transaction((tx) =>
      rt.worker.withWriter(tx, async (writer) => {
        const raw = await tx.get("checkpoint", "jira/" + runId);
        const link = raw && JSON.parse(raw);
        if (link?.connectionId !== sub) fail(404, "Run has no Jira link");
        const event = (await writer.getRun(runId))?.events.findLast(
          (e) => e.type === "run.status_changed",
        );
        if (!event) fail(404, "Missing run transition");
        return { issueId: link.issueId, runId, transitionId: event.id, status: event.payload.to };
      }),
    );
    const result = await connection.bridge.transition(transition, signal);
    return Response.json(result, { status: result.ok ? 200 : 409 });
  }

  if (section === "mcp" && sub === "authorize") {
    if (!["owner", "admin", "maintainer"].includes(role)) fail(403, "Insufficient role");
    const connectionId = typeof b.connectionId === "string" ? b.connectionId : "";
    const connection = options.idJag?.[connectionId];
    if (!connection || !matches(connection, w)) fail(404, "Unknown MCP connection");
    if (!options.runTokenVerifier || typeof b.runToken !== "string")
      fail(401, "Run token required");
    const checked = await verifyRunToken(b.runToken, {
      ...options.runTokenVerifier,
      now: Math.floor(Date.now() / 1000),
    });
    if (!checked.ok) fail(401, "Invalid run token");
    const claims = checked.value,
      target = Object.hasOwn(claims.allowed, connectionId) && claims.allowed[connectionId];
    if (
      !target ||
      claims.obo !== userId ||
      claims.team !== w.teamId ||
      !claims.lease_id ||
      target.resource !== connection.resource ||
      !target.subject ||
      typeof b.tool !== "string" ||
      !target.tools.includes(b.tool)
    )
      fail(403, "Invalid delegated scope");
    const active = await rt.worker.store.transaction((tx) =>
      rt.worker.withWriter(tx, async (writer) => {
        const run = await writer.getRun(claims.run_id);
        return (
          run?.workItem?.requester.kind === "user" &&
          run.workItem.requester.id === userId &&
          run.run.status === "running" &&
          (!directory ||
            directory.eligible(userId, await tx.get("checkpoint", "owner/" + claims.run_id))) &&
          (!options.modelWithdrawal ||
            (await options.modelWithdrawal.withdrawal.allows(tx, claims.run_id)))
        );
      }),
    );
    if (!active) fail(403, "Inactive delegated run");
    const stamp = directory?.capture(userId);
    const result = await connection.broker.use(
      {
        tenantId: w.tenantId,
        teamId: w.teamId,
        cellId: connection.cellId,
        resource: connection.resource,
        connectionId,
        userId,
        subject: target.subject,
        tool: b.tool,
        leaseId: claims.lease_id,
        runId: claims.run_id,
        runTokenJti: claims.jti,
        runTokenExpiresAt: claims.exp,
        revocationGen: stamp ? JSON.parse(stamp)[2] : 0,
      },
      b.input,
    );
    if (!result.ok) return Response.json(result, { status: 403 });
    return Response.json(result, { status: 200 });
  }

  if (section === "model-withdrawal") {
    const runtime = options.modelWithdrawal;
    if (!runtime) fail(404, "Model withdrawal not configured");
    if (!["owner", "admin"].includes(role)) fail(403, "Admin role required");
    if (sub === "reconcile") {
      const reconcileResults = await reconcileHosted(runtime, rt);
      const pending = reconcileResults.filter((r) => !r.ok).map((r) => r.runId);
      return Response.json({ reconcileResults, pending }, { status: pending.length ? 202 : 200 });
    }
    if (sub && sub !== "lift") fail(404, "Unknown withdrawal action");
    const isFactoryOp = runtime.factoryOperator
      ? Boolean(await runtime.factoryOperator(userId))
      : false;
    const operator: AutonomyOperator = {
      userId,
      roles: ["admin"],
      tenantId: w.tenantId,
      teamId: w.teamId,
      factoryOperator: isFactoryOp,
    };
    const isLift = sub === "lift";
    const cmd = {
      target: b.target as Parameters<HostedModelWithdrawal["withdraw"]>[2]["target"],
      reason: typeof b.reason === "string" ? b.reason : "",
      expectedGeneration: typeof b.expectedGeneration === "number" ? b.expectedGeneration : -1,
      model: b.model as ModelId,
    };
    const entry = { cmd, operator, lift: isLift };
    const global = cmd.target?.kind === "global";
    const outcome = await (global ? catalog : rt.worker.store).transaction(async (tx) => {
      const result = await change(runtime.withdrawal, tx, entry);
      if (global && result.ok) {
        const log = JSON.parse((await tx.get("checkpoint", globalKey)) ?? "[]");
        await tx.put("checkpoint", globalKey, JSON.stringify([...log, entry]));
      }
      return result;
    });
    if (!outcome.ok) {
      const status =
        outcome.error === "forbidden" ? 403 : outcome.error === "stale_or_unchanged" ? 409 : 400;
      return Response.json(outcome, { status });
    }
    const targets = global ? await workspaces() : [rt];
    const reconcileResults = (
      await Promise.all(targets.map((t) => reconcileHosted(runtime, t)))
    ).flat();
    const pending = reconcileResults.filter((r) => !r.ok).map((r) => r.runId);
    return Response.json(
      {
        ...outcome,
        ...(global && { runIds: reconcileResults.map((r) => r.runId) }),
        reconcileResults,
        pending,
      },
      { status: pending.length ? 202 : 200 },
    );
  }

  if (section === "native-runners" && sub === "admit") {
    if (
      role !== "admin" &&
      !(await (options.modelWithdrawal?.factoryOperator ?? options.factoryOperator)?.(userId))
    )
      fail(403, "Operator or admin required");
    const providerId = typeof b.providerId === "string" ? b.providerId : "";
    const provider = options.nativeProviders?.[providerId];
    if (!provider) fail(404, "Unknown native runner provider");
    const claim = b.claim as NativeClaimRequest | undefined;
    if (!claim) fail(400, "Native runner claim required");
    try {
      const reservation = await provider.reserve({
        ...claim,
        tenantId: w.tenantId,
        tenancy: "hosted-multi-tenant",
      });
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

  fail(404, "Unknown governance route");
}

export type { JiraBridgeOptions };

/** Installation and AAD links come from enrollment. Approval facts, identity status
 * and the decision receipt come from the bound hosted workspace. */
export function createHostedTeamsCallbacks(
  rt: WorkspaceRuntime,
  enrollment: Pick<
    TeamsApprovalOptions,
    "verify" | "installation" | "identity" | "placement" | "now"
  >,
  webOrigin: string,
) {
  const { worker } = rt;
  const callbacks = createTeamsApprovalCallbacks({
    ...enrollment,
    store: worker.store,
    async installation(tx, conversation) {
      const installation = await enrollment.installation(tx, conversation);
      const w = await rt.workspace();
      return installation &&
        installation.scope.tenantId === w.tenantId &&
        installation.scope.teamId === w.teamId
        ? installation
        : undefined;
    },
    async directory() {
      const w = await rt.workspace();
      return directoryView({
        owner: w.members.find((m) => m.role === "owner")!.userId,
        groups: [],
        bindings: [],
        users: w.members.map((m) => ({
          id: m.userId,
          displayName: m.userId,
          identities: [],
          status: rt.directory && !rt.directory.active(m.userId) ? "deactivated" : "active",
          roles: [m.role === "viewer" ? "viewer" : "approver"],
        })),
      });
    },
    async approval(tx, _installation, id) {
      const runId = await tx.get("checkpoint", "approval-run/" + id);
      if (!runId) return;
      return worker.withWriter(tx, async (writer) => {
        const r = await writer.getRun(runId),
          a = r?.approvals?.find((v) => v.approvalId === id);
        const hash = a?.bindsTo.find((b) => b.name === "change")?.hash;
        if (!a || !hash || !r?.workItem) return;
        const runnerOwner = await tx.get(
          "checkpoint",
          `review-contributor/${runId}/${a.stage.attempt}`,
        );
        const contributors = r.events.flatMap((e) =>
          e.type === "artifact.recorded" && e.actor.kind === "user" ? [e.actor] : [],
        );
        return {
          artifactHash: hash,
          open: r.run.status === "awaiting_approval" && a.status === "open",
          risk: r.run.riskTier ?? "high",
          webRequired: !a.rules?.channels?.includes("teams") || a.rules.reason === true,
          channels: a.rules?.channels ?? [],
          requester: r.workItem.requester,
          contributors: [
            ...contributors,
            ...a.excluded,
            ...(runnerOwner ? [{ kind: "user" as const, id: runnerOwner }] : []),
          ],
          bindings: a.bindsTo,
          evidenceUrl: new URL("/runs/" + runId, webOrigin).href,
          ...(a.expiresAt && { expiresAt: Date.parse(a.expiresAt) }),
        };
      });
    },
    async apply(tx, input) {
      const runId = await tx.get("checkpoint", "approval-run/" + input.approvalId);
      if (!runId) throw Error("Missing approval run");
      const decisionId = crypto.randomUUID();
      const outcome = await worker.decideTeams(
        tx,
        runId,
        {
          kind: "decide",
          approvalId: input.approvalId,
          decision: "approve",
          bindsTo: [...input.bindings],
        },
        input.actor,
        decisionId,
        { channel: "teams" },
      );
      if (!outcome.ok)
        return { ok: false, error: { code: "not_eligible", message: "Approval refused" } };
      await tx.put("checkpoint", "teams-decision/" + decisionId, runId);
      return { ok: true, value: { decisionId } };
    },
  });
  return {
    issue: callbacks.issue,
    async handle(authorization: string | undefined, body: unknown) {
      const result = await callbacks.handle(authorization, body);
      if (result.kind === "recorded") {
        await rt.sync();
        const runId = await worker.store.transaction((tx) =>
          tx.get("checkpoint", "teams-decision/" + result.decisionId),
        );
        if (runId) worker.schedule(runId);
      }
      return result;
    },
  };
}

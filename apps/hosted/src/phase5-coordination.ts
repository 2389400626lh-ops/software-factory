/**
 * Phase 5 Wave 3 (P5-I3) hosted coordination wiring:
 * - Per-run orchestrator backend selection (`local` default, optional `temporal`) and version pinning
 * - Pre-Phase-5 local history replay on the local interpreter
 * - Multi-repo change-group submission, reservation, approval, recovery, partial decision, and
 *   independently approved reverse-order compensation (`@agentrail/change-groups`)
 */
import type { ChangeGroupManifest, createChangeGroupCoordinator } from "@agentrail/change-groups";
import type { RiskTier } from "@agentrail/contracts";
import type { HostedAuthentication } from "@agentrail/directory";
import type { EventStore } from "@agentrail/store";
import {
  createLocalOrchestrator,
  createOrchestratorRouter,
  type Orchestrator,
  type OrchestratorBackend,
  type OrchestratorSignalKind,
  type OrchestratorTimerKind,
  orchestratorExecutionId,
} from "@agentrail/workflow";
import { fail, type Role, type Workspace } from "./model.ts";
import type { HostedDirectory } from "./scim.ts";

export type HostedChangeGroups = ReturnType<typeof createChangeGroupCoordinator>;

export interface HostedCoordinationScope {
  readonly tenantId: string;
  readonly teamId: string;
  readonly cellId: string;
}

export interface HostedWorkspaceCoordination {
  readonly scope: HostedCoordinationScope;
  /** Optional Temporal orchestrator pinned to this workspace's cell. */
  readonly temporal?: Orchestrator;
  /** Default backend for new runs when not explicitly chosen (defaults to `"local"`). */
  readonly defaultBackend?: OrchestratorBackend;
  /** Optional authoritative coordinator epoch reader for the local interpreter. */
  readonly currentEpoch?: () => number | Promise<number>;
  /** Optional multi-repo change-group coordinator bound to this workspace's team and cell. */
  readonly changeGroups?: HostedChangeGroups;
  /** Resolve the authenticated hosted session's directory proof for a user (server-derived). */
  readonly proofFor?: (userId: string) => HostedAuthentication | undefined;
}

export interface HostedCoordinationOptions {
  /** Resolve the opt-in coordination bindings for a workspace (returns undefined when disabled). */
  workspace(
    w: Workspace,
    store: EventStore,
  ): HostedWorkspaceCoordination | undefined | Promise<HostedWorkspaceCoordination | undefined>;
}

const VALID_SIGNAL_KINDS = new Set<OrchestratorSignalKind>([
  "approval",
  "timer",
  "action",
  "effect_receipt",
  "cancel",
]);
const VALID_TIMER_KINDS = new Set<OrchestratorTimerKind>(["approval", "lease", "budget", "sleep"]);
const VALID_OUTCOMES = new Set(["succeeded", "failed", "canceled"] as const);

function matchesScope(scope: HostedCoordinationScope, w: Workspace): boolean {
  return scope.tenantId === w.tenantId && scope.teamId === w.teamId;
}

function orchestratorStatus(code: string): number {
  switch (code) {
    case "not_found":
    case "timer_not_found":
      return 404;
    case "backend_pin_mismatch":
    case "version_pin_mismatch":
    case "stale_epoch":
    case "already_started":
    case "already_terminal":
      return 409;
    case "placement_mismatch":
      return 403;
    case "backend_unavailable":
      return 503;
    default:
      return 400;
  }
}

function changeGroupStatus(error: string): number {
  if (error === "unknown_group") return 404;
  if (
    error === "placement_denied" ||
    error === "forbidden" ||
    error === "not_eligible" ||
    error === "actor_ineligible" ||
    error === "approval_required"
  )
    return 403;
  if (
    error === "atomic_unsupported" ||
    error === "invalid_manifest" ||
    error === "invalid_decision" ||
    error === "invalid_approval"
  )
    return 400;
  return 409;
}

/** Handle authenticated workspace coordination routes under `/api/hosted/workspaces/:id/coordination/...`. */
export async function handleWorkspaceCoordination(
  options: HostedCoordinationOptions | undefined,
  w: Workspace,
  userId: string,
  role: Role,
  segments: readonly string[],
  method: string,
  b: Record<string, unknown>,
  directory: HostedDirectory | undefined,
  store: EventStore,
): Promise<Response> {
  if (!options) fail(404, "Coordination disabled");
  if (directory && !directory.active(userId)) fail(401, "Account revoked");

  const binding = await options.workspace(w, store);
  if (!binding || !matchesScope(binding.scope, w)) fail(404, "Coordination not configured");

  const [section, a, c, d] = segments;

  if (section === "orchestrator") {
    const local = createLocalOrchestrator({
      store,
      ...(binding.currentEpoch && { currentEpoch: binding.currentEpoch }),
    });
    const router = createOrchestratorRouter({
      store,
      local,
      ...(binding.temporal && { temporal: binding.temporal }),
      defaultBackend: binding.defaultBackend ?? "local",
    });

    if (method === "POST" && a === "start" && !c) {
      if (!["owner", "admin", "maintainer"].includes(role)) fail(403, "Insufficient role");
      const runId = typeof b.runId === "string" ? b.runId : "";
      const workflowVersion = typeof b.workflowVersion === "string" ? b.workflowVersion : "";
      const commandId = typeof b.commandId === "string" ? b.commandId : "";
      const coordinatorEpoch = typeof b.coordinatorEpoch === "number" ? b.coordinatorEpoch : 1;
      const backend =
        b.backend === undefined
          ? undefined
          : b.backend === "local" || b.backend === "temporal"
            ? b.backend
            : fail(400, "Invalid orchestrator backend");
      if (!runId || !workflowVersion || !commandId) {
        fail(400, "runId, workflowVersion, and commandId are required");
      }
      const started = await router.start({
        tenantId: w.tenantId,
        teamId: w.teamId,
        cellId: binding.scope.cellId,
        runId,
        workflowVersion,
        coordinatorEpoch,
        commandId,
        ...(backend && { backend }),
        ...(typeof b.input === "object" && b.input !== null
          ? { input: b.input as Record<string, unknown> }
          : {}),
      });
      if (!started.ok) {
        return Response.json(started, { status: orchestratorStatus(started.error.code) });
      }
      return Response.json(started, { status: started.value.duplicate ? 200 : 201 });
    }

    if (a === "runs" && c) {
      let executionId: string;
      try {
        executionId = orchestratorExecutionId(w.tenantId, w.teamId, c);
      } catch {
        fail(400, "Invalid runId");
      }

      if (method === "GET" && !d) {
        const snapshot = await router.inspect(executionId);
        if (!snapshot) fail(404, "Unknown orchestrated run");
        return Response.json({
          ok: true,
          pin: snapshot.pin,
          snapshot,
          history: snapshot.history,
        });
      }

      if (method === "POST" && d === "signal") {
        if (!["owner", "admin", "maintainer", "reviewer"].includes(role)) {
          fail(403, "Insufficient role");
        }
        const commandId = typeof b.commandId === "string" ? b.commandId : "";
        const kind = typeof b.kind === "string" ? (b.kind as OrchestratorSignalKind) : undefined;
        const coordinatorEpoch = typeof b.coordinatorEpoch === "number" ? b.coordinatorEpoch : 1;
        if (!commandId || !kind || !VALID_SIGNAL_KINDS.has(kind)) {
          fail(400, "Invalid signal payload");
        }
        const result = await router.deliverSignal({
          executionId,
          commandId,
          kind,
          coordinatorEpoch,
          payload: {
            ...(typeof b.payload === "object" && b.payload !== null
              ? (b.payload as Record<string, unknown>)
              : {}),
            actorId: userId,
          },
        });
        return Response.json(result, {
          status: result.ok ? 200 : orchestratorStatus(result.error.code),
        });
      }

      if (method === "POST" && d === "sleep") {
        if (!["owner", "admin", "maintainer"].includes(role)) fail(403, "Insufficient role");
        const timerId = typeof b.timerId === "string" ? b.timerId : "";
        const kind = typeof b.kind === "string" ? (b.kind as OrchestratorTimerKind) : undefined;
        const dueAtMs = typeof b.dueAtMs === "number" ? b.dueAtMs : Number.NaN;
        const coordinatorEpoch = typeof b.coordinatorEpoch === "number" ? b.coordinatorEpoch : 1;
        if (!timerId || !kind || !VALID_TIMER_KINDS.has(kind) || !Number.isFinite(dueAtMs)) {
          fail(400, "Invalid sleep timer request");
        }
        const result = await router.sleep({
          executionId,
          timerId,
          kind,
          dueAtMs,
          coordinatorEpoch,
        });
        return Response.json(result, {
          status: result.ok ? 200 : orchestratorStatus(result.error.code),
        });
      }

      if (method === "POST" && d === "timers" && segments[4] && segments[5] === "fire") {
        if (!["owner", "admin", "maintainer"].includes(role)) fail(403, "Insufficient role");
        const coordinatorEpoch = typeof b.coordinatorEpoch === "number" ? b.coordinatorEpoch : 1;
        const result = await router.fireTimer({
          executionId,
          timerId: segments[4],
          coordinatorEpoch,
          ...(typeof b.firedAtMs === "number" ? { firedAtMs: b.firedAtMs } : {}),
        });
        return Response.json(result, {
          status: result.ok ? 200 : orchestratorStatus(result.error.code),
        });
      }

      if (method === "POST" && d === "complete") {
        if (!["owner", "admin", "maintainer"].includes(role)) fail(403, "Insufficient role");
        const commandId = typeof b.commandId === "string" ? b.commandId : "";
        const outcome = b.outcome as "succeeded" | "failed" | "canceled";
        const coordinatorEpoch = typeof b.coordinatorEpoch === "number" ? b.coordinatorEpoch : 1;
        if (!commandId || !VALID_OUTCOMES.has(outcome)) fail(400, "Invalid completion request");
        const result = await router.complete({
          executionId,
          commandId,
          outcome,
          coordinatorEpoch,
          ...(typeof b.detail === "object" && b.detail !== null
            ? { detail: b.detail as Record<string, unknown> }
            : {}),
        });
        return Response.json(result, {
          status: result.ok ? 200 : orchestratorStatus(result.error.code),
        });
      }
    }

    fail(404, "Unknown orchestrator route");
  }

  if (section === "change-groups") {
    const groups = binding.changeGroups;
    if (!groups) fail(404, "Change groups not configured");

    if (method === "POST" && !a) {
      if (!["owner", "admin", "maintainer"].includes(role)) fail(403, "Insufficient role");
      const raw = b.manifest as Partial<ChangeGroupManifest> | undefined;
      if (!raw || typeof raw !== "object") fail(400, "Manifest required");
      // Server pins tenantId, teamId, and cellId to the authenticated workspace scope.
      const manifest: ChangeGroupManifest = {
        ...(raw as ChangeGroupManifest),
        tenantId: w.tenantId,
        teamId: w.teamId,
        cellId: binding.scope.cellId,
      };
      const result = await groups.submit(manifest);
      return Response.json(result, {
        status: result.ok ? 201 : changeGroupStatus(result.error),
      });
    }

    if (a && method === "GET" && !c) {
      const result = await groups.get(a);
      return Response.json(result, {
        status: result.ok ? 200 : changeGroupStatus(result.error),
      });
    }

    if (a && method === "POST" && c === "approve" && !d) {
      if (role === "viewer") fail(403, "Approver role required");
      const proof = binding.proofFor?.(userId);
      if (!proof) fail(403, "Missing authenticated identity proof");
      const manifestDigest = typeof b.manifestDigest === "string" ? b.manifestDigest : "";
      const repoId = typeof b.repoId === "string" ? b.repoId : "";
      const riskTier = b.riskTier as RiskTier | undefined;
      if (
        !manifestDigest ||
        !repoId ||
        (riskTier !== "low" && riskTier !== "medium" && riskTier !== "high")
      ) {
        fail(400, "manifestDigest, repoId, and riskTier required");
      }
      const result = await groups.approveGroup(a, {
        manifestDigest,
        repoId,
        riskTier,
        actor: { kind: "user", id: userId },
        proof,
        channel: "web",
      });
      return Response.json(result, {
        status: result.ok ? 200 : changeGroupStatus(result.error),
      });
    }

    if (a && method === "POST" && c === "resume" && !d) {
      if (!["owner", "admin", "maintainer"].includes(role)) fail(403, "Insufficient role");
      const result = await groups.resume(a);
      return Response.json(result, {
        status: result.ok ? 200 : changeGroupStatus(result.error),
      });
    }

    if (a && method === "POST" && c === "decision" && !d) {
      if (!["owner", "admin"].includes(role)) fail(403, "Admin role required");
      const proof = binding.proofFor?.(userId);
      if (!proof) fail(403, "Missing authenticated identity proof");
      const choice = b.choice;
      const partialDigest = typeof b.partialDigest === "string" ? b.partialDigest : "";
      if ((choice !== "stop" && choice !== "compensate") || !partialDigest) {
        fail(400, "choice ('stop' | 'compensate') and partialDigest required");
      }
      const result = await groups.recordPartialDecision(a, partialDigest, choice, {
        actor: { kind: "user", id: userId },
        proof,
      });
      return Response.json(result, {
        status: result.ok ? 200 : changeGroupStatus(result.error),
      });
    }

    if (a && method === "POST" && c === "reverts" && !d) {
      if (!["owner", "admin"].includes(role)) fail(403, "Admin role required");
      const result = await groups.openRevertRuns(a);
      return Response.json(result, {
        status: result.ok ? 200 : changeGroupStatus(result.error),
      });
    }

    if (a && method === "POST" && c === "reverts" && d === "execute") {
      if (!["owner", "admin"].includes(role)) fail(403, "Admin role required");
      const result = await groups.executeCompensation(a);
      return Response.json(result, {
        status: result.ok ? 200 : changeGroupStatus(result.error),
      });
    }

    if (a && method === "POST" && c === "reverts" && d && segments[4] === "approve") {
      if (role === "viewer") fail(403, "Approver role required");
      const proof = binding.proofFor?.(userId);
      if (!proof) fail(403, "Missing authenticated identity proof");
      const repoId = decodeURIComponent(d);
      const revertArtifactHash =
        typeof b.revertArtifactHash === "string" ? b.revertArtifactHash : "";
      const currentLiveHeadSha =
        typeof b.currentLiveHeadSha === "string" ? b.currentLiveHeadSha : "";
      const riskTier = b.riskTier as RiskTier | undefined;
      if (
        !revertArtifactHash ||
        !currentLiveHeadSha ||
        (riskTier !== "low" && riskTier !== "medium" && riskTier !== "high")
      ) {
        fail(400, "revertArtifactHash, currentLiveHeadSha, and riskTier required");
      }
      const result = await groups.approveRevert(a, {
        groupId: a,
        repoId,
        revertArtifactHash,
        currentLiveHeadSha,
        riskTier,
        actor: { kind: "user", id: userId },
        proof,
        channel: "web",
      });
      return Response.json(result, {
        status: result.ok ? 200 : changeGroupStatus(result.error),
      });
    }

    fail(404, "Unknown change-groups route");
  }

  fail(404, "Unknown coordination route");
}

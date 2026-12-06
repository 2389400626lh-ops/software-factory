import { isDeepStrictEqual } from "node:util";
import {
  type AutonomyScopeView,
  type AutonomySwitchChangedEvent,
  type DemoteAutonomyRequest,
  type EventEnvelope,
  type SetAutonomySwitchRequest,
  type SwitchTarget,
  validateRef,
} from "@agentrail/contracts";
import type { Domain, Json, Views } from "@agentrail/core";
import {
  type AutonomyDigest,
  type AutonomyPolicy,
  type AutonomyState,
  createAutonomyProjection,
  evaluateAutonomy,
} from "@agentrail/ledger";
import type { StoreTransaction } from "@agentrail/store";
import { advanceGeneration, type GenerationSwitch } from "./generation.ts";

export type ControlCommand =
  | { kind: "switch"; request: SetAutonomySwitchRequest }
  | { kind: "demote"; request: DemoteAutonomyRequest; operator: string };

const switchKey = (t: SwitchTarget) =>
  JSON.stringify(t.kind === "global" ? ["global"] : [t.tenantId, t.teamId, t.workflow]);
const scopeRow = (key: string): `autonomy:${string}` => `autonomy:${key}`;

export function createAutonomyControlDomain(
  policies: readonly AutonomyPolicy[],
  digest: AutonomyDigest,
  /** Verified writer lineage, including retired writers whose receipts remain authoritative. */
  writers: readonly string[],
) {
  type Switches = Record<string, GenerationSwitch>;
  const domain: Domain<ControlCommand, Views> = {
    projections: {
      autonomySwitches: {
        version: 1,
        initial: {},
        appliesTo: (e) => e.type === "autonomy.switch_changed" && writers.includes(e.node),
        reduce(state, event) {
          const p = (event as AutonomySwitchChangedEvent).payload;
          const key = switchKey(p.target);
          const current = (state as Switches)[key]?.generation ?? 0;
          if (p.generation !== current + 1) throw Error("autonomy switch generation gap");
          return {
            ...(state as Switches),
            [key]: { generation: p.generation, enabled: p.enabled },
          };
        },
      },
    },
    accepts: (e) =>
      writers.includes(e.node) &&
      (e.type === "autonomy.switch_changed" || e.type === "autonomy.demoted") &&
      validateRef(
        `events.schema.json#/$defs/${e.type === "autonomy.demoted" ? "AutonomyDemotedEvent" : "AutonomySwitchChangedEvent"}`,
        e,
      ).ok,
    decide(cmd, views) {
      const { body } = cmd;
      if (body.kind === "switch" && cmd.actor.kind === "user") {
        const { target, expectedGeneration, enabled, reason } = body.request;
        const current = (views.autonomySwitches as Switches)[switchKey(target)] ?? {
          generation: 0,
          enabled: false,
        };
        const next = advanceGeneration(current, expectedGeneration, enabled);
        return next
          ? [
              {
                type: "autonomy.switch_changed",
                typeVersion: 1,
                payload: { target, reason, ...next },
              },
            ]
          : [];
      }
      if (body.kind === "demote" && cmd.actor.kind === "user" && cmd.actor.id === body.operator) {
        const { expectedFence, reason } = body.request;
        const scope = views[scopeRow(expectedFence.scopeKey)] as AutonomyState | undefined;
        if (!scope || !isDeepStrictEqual(scope.fence, expectedFence)) return [];
        const epoch = expectedFence.epoch + 1,
          transitionSeq = expectedFence.transitionSeq + 1;
        if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(transitionSeq)) return [];
        const fence = {
          ...expectedFence,
          epoch,
          transitionSeq,
          transitionId: cmd.key,
          mode: "approve",
        };
        return [
          {
            type: "autonomy.demoted",
            typeVersion: 1,
            payload: {
              fence,
              reason: "operator",
              evidenceId: JSON.stringify([cmd.key, body.operator, reason]),
            },
          },
        ];
      }
      return [];
    },
  };
  // Install these global projections AFTER composeDomains: ledger scopes consume all streams.
  const scopeProjections: Record<
    `autonomy:${string}`,
    {
      version: number;
      initial: Json;
      reduce: (state: Json, event: EventEnvelope) => Json;
    }
  > = {};
  const scopes = new Map<string, AutonomyPolicy>();
  for (const input of policies) {
    const policy = structuredClone({ ...input, authorityNodes: [...writers] });
    const projection = createAutonomyProjection(policy, digest);
    const key = projection.initial.fence.scopeKey;
    if (scopes.has(key)) throw Error("duplicate autonomy scope");
    scopes.set(key, policy);
    scopeProjections[scopeRow(key)] = {
      version: projection.version,
      initial: projection.initial as unknown as Json,
      reduce: (s, e) => projection.reduce(s as unknown as AutonomyState, e) as unknown as Json,
    };
  }
  return {
    domain,
    scopeProjections,
    policy: (key: string) => scopes.get(key),
    hasWorkflow: (tenantId: string, teamId: string, workflow: string) =>
      [...scopes.values()].some(
        (p) =>
          p.scope.tenantId === tenantId && p.scope.teamId === teamId && p.workflow === workflow,
      ),
    async readScope(
      tx: Pick<StoreTransaction, "get" | "latest">,
      key: string,
      now: number,
    ): Promise<AutonomyScopeView | undefined> {
      const policy = scopes.get(key);
      if (!policy) return;
      const raw = await tx.get("projection", JSON.stringify([scopeRow(key)]));
      if (!raw) return;
      const state: AutonomyState = JSON.parse(raw);
      if (state.fence.scopeKey !== key) throw Error("autonomy scope mismatch");
      for (const writer of writers) {
        const head = await tx.latest(writer);
        if ((head?.seq ?? 0) !== (state.through[JSON.stringify([writer])] ?? 0))
          throw Error("stale autonomy projection");
      }
      const evaluatedAt = new Date(Math.max(now, Date.parse(state.evaluatedAt))).toISOString();
      const { eligible } = evaluateAutonomy({ ...state, evaluatedAt }, policy, digest);
      const audits = Object.values(state.audits);
      const oldestPendingAt = audits.map((a) => a.enqueuedAt).sort()[0];
      const allowed =
        eligible &&
        state.eligible &&
        state.fence.mode === "auto" &&
        !state.backlogPaused &&
        !state.teamSwitchActive &&
        !state.globalSwitchActive;
      const view = {
        fence: state.fence,
        teamSwitchActive: state.teamSwitchActive,
        globalSwitchActive: state.globalSwitchActive,
        eligible: allowed,
        reasons: allowed ? [] : ["human_approval_required"],
        pendingAudits: audits.length,
        ...(oldestPendingAt && { oldestPendingAt }),
      };
      if (!validateRef("domain.schema.json#/$defs/AutonomyScopeView", view).ok)
        throw Error("invalid autonomy view");
      return view;
    },
  };
}

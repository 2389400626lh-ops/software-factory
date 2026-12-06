import { isDeepStrictEqual } from "node:util";
import {
  type AuthorityFence,
  type AutonomyAuditCompletedPayload,
  autonomyScopeKey,
  type EventId,
  type FactoryEvent,
  type StageInstance,
  validateRef,
} from "@agentrail/contracts";
import type { Command, Domain, Handled, Json, Views } from "@agentrail/core";
import { parseDuration } from "@agentrail/gates";
import {
  type AutonomyDigest,
  type AutonomyPolicy,
  type AutonomyState,
  evaluateAutonomy,
} from "@agentrail/ledger";
import type { StoreTransaction } from "@agentrail/store";
import { createAutonomyControlDomain, createAutonomyControls } from "../autonomy/index.ts";

type Demotion = { eventId: EventId; at: string; reason: string; epoch: number };
type ScopeState = AutonomyState & { demotions?: Demotion[] };

function demotionReason(e: FactoryEvent, state: ScopeState): string {
  switch (e.type) {
    case "autonomy.demoted":
      return e.payload.reason;
    case "autonomy.switch_changed":
      return "kill_switch";
    case "autonomy.audit_completed":
      return e.payload.outcome === "fail" ? "failed_audit" : "audit_backlog";
    case "autonomy.incident_recorded":
      return "incident";
    case "change.reverted":
      return "revert";
    default:
      return state.backlogPaused ? "audit_backlog" : "eligibility_lost";
  }
}

export type PromotionRequest = {
  expectedFence: AuthorityFence;
  cohortDigest: string;
  mode: "shadow" | "auto";
};
type AuditDecision = Pick<AutonomyAuditCompletedPayload, "outcome" | "reason">;
type OperatorCommand =
  | ({ kind: "promote" } & PromotionRequest)
  | ({
      kind: "audit";
      scopeKey: string;
      policyDigest: string;
      auditId: string;
      stage: StageInstance;
    } & AuditDecision);

type Writer = {
  handle(
    command: Command<OperatorCommand | import("../autonomy/index.ts").ControlCommand>,
  ): Promise<Handled>;
  underAuthority<T>(work: (tx: StoreTransaction, now: number) => Promise<T>): Promise<T>;
};
const projection = (key: string) => `autonomy:${key}` as const;
const stream = "autonomy:operator";
const evaluated = (state: AutonomyState, now: number) => ({
  ...state,
  evaluatedAt: new Date(Math.max(now, Date.parse(state.evaluatedAt))).toISOString(),
});
const eventSchema = (type: "autonomy.promoted" | "autonomy.audit_completed") =>
  `events.schema.json#/$defs/${type === "autonomy.promoted" ? "AutonomyPromotedEvent" : "AutonomyAuditCompletedEvent"}`;

function canPromote(
  state: AutonomyState,
  policy: AutonomyPolicy,
  check: ReturnType<typeof evaluateAutonomy>,
  mode: PromotionRequest["mode"],
) {
  if (!check.cohort || state.globalSwitchActive || state.teamSwitchActive || state.backlogPaused)
    return false;
  const maxAge = parseDuration(policy.floor?.audit_backlog_max_age ?? "");
  if (maxAge === undefined || !policy.floor) return false;
  const pending = Object.values(state.audits);
  if (
    pending.length > policy.floor.audit_backlog_max_count ||
    pending.some((audit) => Date.parse(state.evaluatedAt) - Date.parse(audit.enqueuedAt) > maxAge)
  )
    return false;
  return mode === "shadow"
    ? state.fence.mode === "approve"
    : state.fence.mode === "shadow" && check.eligible;
}

/** Add both authority domains before composing the engine. Register scope projections after composition. */
export function createPhase4Authority(
  policies: readonly AutonomyPolicy[],
  digest: AutonomyDigest,
  writers: readonly string[],
) {
  const catalog = createAutonomyControlDomain(policies, digest, writers);
  const keys = policies.map((policy) => autonomyScopeKey(policy.scope, policy.behavior, digest));
  const domain: Domain<OperatorCommand, Views> = {
    projections: {},
    accepts: (e) =>
      writers.includes(e.node) &&
      (e.type === "autonomy.promoted" || e.type === "autonomy.audit_completed") &&
      validateRef(eventSchema(e.type), e).ok,
    decide(cmd, views, now) {
      const request = cmd.body;
      const key = request.kind === "promote" ? request.expectedFence.scopeKey : request.scopeKey;
      const state = views[projection(key)] as unknown as AutonomyState | undefined;
      const policy = catalog.policy(key);
      if (!state || !policy) return [];
      if (request.kind === "audit") {
        if (cmd.actor.kind !== "user" || request.policyDigest !== state.fence.policyDigest)
          return [];
        const audit = Object.hasOwn(state.audits, request.auditId) && state.audits[request.auditId];
        if (!audit) return [];
        const { enqueuedAt: _, ...binding } = audit;
        return [
          {
            type: "autonomy.audit_completed",
            typeVersion: 1,
            payload: {
              ...binding,
              stage: request.stage,
              outcome: request.outcome,
              reason: request.reason,
            },
          },
        ];
      }
      if (cmd.actor.kind !== "system" || !isDeepStrictEqual(state.fence, request.expectedFence))
        return [];
      const cut = evaluated(state, now);
      const check = evaluateAutonomy(cut, policy, digest);
      if (
        check.cohort?.cohortDigest !== request.cohortDigest ||
        !canPromote(cut, policy, check, request.mode) ||
        !Number.isSafeInteger(state.fence.transitionSeq + 1)
      )
        return [];
      return [
        {
          type: "autonomy.promoted",
          typeVersion: 1,
          payload: {
            fence: {
              ...state.fence,
              mode: request.mode,
              transitionId: cmd.key,
              transitionSeq: state.fence.transitionSeq + 1,
            },
            cohort: check.cohort,
          },
        },
      ];
    },
  };

  // The ledger reducer remains the source of truth for epoch transitions. Keep a bounded recent
  // history alongside the scope so implicit revocations are visible without scanning the journal.
  const scopeProjections: typeof catalog.scopeProjections = {};
  for (const key of keys) {
    const name = projection(key);
    const entry = catalog.scopeProjections[name];
    if (!entry) throw Error("missing autonomy scope");
    scopeProjections[name] = {
      ...entry,
      version: entry.version + 1,
      reduce(previous, envelope) {
        const before = previous as unknown as ScopeState;
        const next = entry.reduce(previous, envelope) as unknown as ScopeState;
        if (next.fence.epoch <= before.fence.epoch) return next as unknown as Json;
        const demotion = {
          eventId: envelope.id,
          at: envelope.occurredAt,
          epoch: next.fence.epoch,
          reason: demotionReason(envelope as FactoryEvent, next),
        };
        return {
          ...next,
          demotions: [...(before.demotions ?? []).slice(-49), demotion],
        } as unknown as Json;
      },
    };
  }
  return {
    catalog,
    domains: [
      { prefix: "autonomy:", domain: catalog.domain },
      { prefix: stream, domain },
    ],
    scopeProjections,
    bind(writer: Writer) {
      const controls = createAutonomyControls(catalog, writer);
      return {
        controls,
        keys,
        globalSwitch() {
          return writer.underAuthority(async (tx) => {
            const raw = await tx.get("projection", JSON.stringify(["autonomySwitches"]));
            const switches = raw ? JSON.parse(raw) : {};
            return (
              (switches[JSON.stringify(["global"])] as
                | { generation: number; enabled: boolean }
                | undefined) ?? { generation: 0, enabled: false }
            );
          });
        },
        policy: catalog.policy,
        async read(key: string, history: boolean) {
          const policy = catalog.policy(key);
          if (!policy) return;
          return writer.underAuthority(async (tx, now) => {
            const view = await catalog.readScope(tx, key, now);
            const raw = await tx.get("projection", JSON.stringify([projection(key)]));
            // A fresh store has no materialized scope until its first event.
            const initial = catalog.scopeProjections[projection(key)]?.initial;
            const state = (raw ? JSON.parse(raw) : initial) as ScopeState | undefined;
            if (!state) return;
            const cut = evaluated(state, now);
            const check = evaluateAutonomy(cut, policy, digest);
            const cohort = check.cohort;
            const audits = Object.values(state.audits);
            const oldest = audits.map((a) => a.enqueuedAt).sort()[0];
            return {
              status: {
                fence: view?.fence ?? state.fence,
                eligible: view?.eligible ?? false,
                reasons: view?.reasons ?? ["human_approval_required"],
                workflow: policy.workflow,
                target: {
                  kind: "workflow" as const,
                  tenantId: policy.scope.tenantId,
                  teamId: policy.scope.teamId,
                  workflow: policy.workflow,
                },
                workflowSwitchActive: state.teamSwitchActive,
                globalSwitchActive: state.globalSwitchActive,
                pendingAudits: audits.length,
                oldestPendingAgeMs: oldest
                  ? Date.parse(cut.evaluatedAt) - Date.parse(oldest)
                  : null,
                demotions: history ? (state.demotions ?? []) : [],
                promotion: {
                  status: !cohort?.eligibleRuns
                    ? ("insufficient_data" as const)
                    : check.eligible
                      ? ("eligible" as const)
                      : ("ineligible" as const),
                  cohort: cohort ?? null,
                  thresholds: policy.settings?.promote_when ?? null,
                  shadowAgreement: cohort?.eligibleRuns
                    ? cohort.agreements / cohort.eligibleRuns
                    : null,
                  canEnableShadow: canPromote(cut, policy, check, "shadow"),
                  canPromoteToAuto: canPromote(cut, policy, check, "auto"),
                },
              },
              audits,
            };
          });
        },
        async commit(command: Command<OperatorCommand>): Promise<EventId | undefined> {
          const result = await writer.handle(command);
          if (!result.ok) throw Error("authority unavailable");
          return result.ids[0];
        },
      };
    },
  };
}

export type Phase4Authority = ReturnType<ReturnType<typeof createPhase4Authority>["bind"]>;
export const PHASE4_OPERATOR_STREAM = stream;

import { randomUUID } from "node:crypto";
import {
  type AutonomyScopeView,
  type DemoteAutonomyRequest,
  type EventId,
  type Role,
  type SetAutonomySwitchRequest,
  type SwitchReceipt,
  validateRef,
} from "@agentrail/contracts";
import type { Command, Handled } from "@agentrail/core";
import type { StoreTransaction } from "@agentrail/store";
import type { ControlCommand, createAutonomyControlDomain } from "./domain.ts";

/** Construct from the listener's authenticated human and current directory grants only. */
export type AutonomyOperator = {
  userId: string;
  roles: readonly Role[];
  tenantId: string;
  teamId: string;
  /** Independent installation-wide grant. A team's admin role alone cannot stop other teams. */
  factoryOperator?: boolean;
};
type Catalog = ReturnType<typeof createAutonomyControlDomain>;
type Result<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 401 | 403 | 404 | 409 | 503; error: string };
const denied = (status: 400 | 401 | 403 | 404 | 409 | 503, error: string) => ({
  ok: false as const,
  status,
  error,
});
const unavailable = () => denied(503, "authority_unavailable");
function authorize(
  who: AutonomyOperator | undefined,
  target: { tenantId: string; teamId: string } | undefined,
) {
  if (!who?.userId) return denied(401, "unauthenticated");
  if (
    !who.roles.includes("admin") ||
    (target
      ? who.tenantId !== target.tenantId || who.teamId !== target.teamId
      : who.factoryOperator !== true)
  )
    return denied(403, "role_required");
}

export function createAutonomyControls(
  catalog: Catalog,
  writer: {
    handle(cmd: Command<ControlCommand>): Promise<Handled>;
    /** Run under the coordinator gate and the same store lock as handle (engine.retentionTransaction). */
    underAuthority<T>(f: (tx: StoreTransaction, now: number) => Promise<T>): Promise<T>;
  },
) {
  async function command(body: ControlCommand, operator: string): Promise<Result<EventId>> {
    try {
      const r = await writer.handle({
        key: `autonomy:${randomUUID()}`,
        stream: "autonomy:controls",
        body,
        actor: { kind: "user", id: operator },
      });
      if (!r.ok) return unavailable();
      return r.ids[0] ? { ok: true, value: r.ids[0] } : denied(409, "stale_authority");
    } catch {
      return unavailable();
    }
  }
  function scopeAccess(who: AutonomyOperator | undefined, key: string) {
    if (!who?.userId) return denied(401, "unauthenticated");
    const policy = catalog.policy(key);
    if (!policy) return denied(404, "unknown_scope");
    return authorize(who, policy.scope);
  }
  function withScope<T>(
    key: string,
    work: (view: AutonomyScopeView, tx: StoreTransaction) => Promise<T>,
  ) {
    return writer.underAuthority(async (tx, now) => {
      const view = await catalog.readScope(tx, key, now);
      if (!view) throw Error("missing authority");
      return work(view, tx);
    });
  }
  return {
    withScope,
    async setSwitch(
      who: AutonomyOperator | undefined,
      input: unknown,
    ): Promise<Result<SwitchReceipt>> {
      if (!who?.userId) return denied(401, "unauthenticated");
      const parsed = validateRef<SetAutonomySwitchRequest>(
        "domain.schema.json#/$defs/SetAutonomySwitchRequest",
        input,
      );
      if (!parsed.ok || !parsed.value.reason.trim()) return denied(400, "invalid_switch");
      const request = parsed.value,
        { target, enabled, expectedGeneration } = request;
      const refused = authorize(who, target.kind === "global" ? undefined : target);
      if (refused) return refused;
      if (
        target.kind === "workflow" &&
        !catalog.hasWorkflow(target.tenantId, target.teamId, target.workflow)
      )
        return denied(404, "unknown_scope");
      const r = await command({ kind: "switch", request }, who.userId);
      return r.ok
        ? {
            ok: true,
            value: { eventId: r.value, target, enabled, generation: expectedGeneration + 1 },
          }
        : r;
    },
    async demote(
      who: AutonomyOperator | undefined,
      key: string,
      input: unknown,
    ): Promise<Result<EventId>> {
      const refused = scopeAccess(who, key);
      if (refused || !who) return refused ?? denied(401, "unauthenticated");
      const r = validateRef<DemoteAutonomyRequest>(
        "domain.schema.json#/$defs/DemoteAutonomyRequest",
        input,
      );
      if (!r.ok || r.value.expectedFence.scopeKey !== key || !r.value.reason.trim())
        return denied(400, "invalid_demotion");
      return command({ kind: "demote", request: r.value, operator: who.userId }, who.userId);
    },
    async status(
      who: AutonomyOperator | undefined,
      key: string,
    ): Promise<Result<AutonomyScopeView>> {
      const refused = scopeAccess(who, key);
      if (refused) return refused;
      try {
        return { ok: true, value: await withScope(key, async (view) => view) };
      } catch {
        return unavailable();
      }
    },
  };
}

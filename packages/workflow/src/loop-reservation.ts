import type { Limits, LoopStage, Usage } from "@agentrail/contracts";
import type { EventStore } from "@agentrail/store";
import type { CompiledWorkflow } from "./compile.ts";
import { loopLimits } from "./loop.ts";
import type { RunView } from "./state.ts";

export const usageUsd = (usage: readonly Usage[]) =>
  usage.reduce((sum, item) => sum + item.costUsd, 0);
export function loopAllowance(view: RunView, def: LoopStage, parent: Limits, now: number) {
  const active = view.loop;
  if (!active) return undefined;
  const limits = loopLimits(def, parent);
  const iterationRemaining = limits.iterationUsd - usageUsd(view.usage.slice(active.usageFrom));
  const loopRemaining = limits.totalUsd - usageUsd(view.usage.slice(active.loopUsageFrom));
  const parentRemaining = (parent.max_cost_usd ?? Infinity) - usageUsd(view.usage);
  const until = Math.min(
    active.startedAt + limits.totalMs,
    active.iterationAt + limits.iterationMs,
  );
  return {
    maxCostUsd: Math.min(iterationRemaining, loopRemaining, parentRemaining),
    maxMinutes: (until - now) / 60000,
    exhaustedTotal:
      loopRemaining <= 0 || parentRemaining <= 0 || now >= active.startedAt + limits.totalMs,
    exhaustedIteration: iterationRemaining <= 0 || now >= until,
    reservation: {
      loopKey: `factory/${view.runId}/${def.id}/a${active.stage.attempt}`,
      loopMaxUsd: Math.min(
        limits.totalUsd,
        (parent.max_cost_usd ?? Infinity) - usageUsd(view.usage.slice(0, active.loopUsageFrom)),
      ),
      key: `factory/${view.runId}/${def.id}/a${active.stage.attempt}/i${active.iteration}`,
      maxUsd: Math.min(
        limits.iterationUsd,
        limits.totalUsd - usageUsd(view.usage.slice(active.loopUsageFrom, active.usageFrom)),
        (parent.max_cost_usd ?? Infinity) - usageUsd(view.usage.slice(0, active.usageFrom)),
      ),
      expiresAt: until,
    },
  };
}
export function remainingLoopBudget(view: RunView, config: CompiledWorkflow, now: number) {
  const def = config.definition.spec.stages.find((s) => s.id === view.loop?.stage.id);
  if (def?.kind === "loop")
    return loopAllowance(
      view,
      def,
      view.limits ?? {
        ...config.factoryDefaults.limits,
        ...config.definition.spec.defaults?.limits,
      },
      now,
    );
}

export type ProxyReservation = {
  key: string;
  maxUsd: number;
  expiresAt: number;
  loopKey: string;
  loopMaxUsd: number;
};
/** Reserve the worst-case price before forwarding a model call. Ambiguous delivery keeps its hold.
 * The issuer supplies the grant from its token record, never from the model request. */
export function proxyReservationBook(store: EventStore, now: () => number) {
  type Charges = Record<string, { iteration: string; held: number; actual?: number }>;
  const rowKey = (grant: ProxyReservation) => JSON.stringify(["loop-proxy", grant.loopKey]);
  return {
    reserve(grant: ProxyReservation, callId: string, worstCase: number) {
      return store.transaction(async (tx) => {
        if (
          !Number.isFinite(worstCase) ||
          worstCase < 0 ||
          !Number.isFinite(grant.maxUsd) ||
          !Number.isFinite(grant.loopMaxUsd) ||
          !Number.isFinite(grant.expiresAt) ||
          grant.expiresAt <= now()
        )
          return false;
        const key = rowKey(grant);
        const calls: Charges = JSON.parse((await tx.get("lease", key)) ?? "{}");
        const id = JSON.stringify([grant.key, callId]);
        if (Object.hasOwn(calls, id)) return false;
        const used = Object.values(calls).reduce((n, c) => n + (c.actual ?? c.held), 0);
        const iterationUsed = Object.values(calls)
          .filter((c) => c.iteration === grant.key)
          .reduce((n, c) => n + (c.actual ?? c.held), 0);
        if (used + worstCase > grant.loopMaxUsd || iterationUsed + worstCase > grant.maxUsd)
          return false;
        calls[id] = { iteration: grant.key, held: worstCase };
        await tx.put("lease", key, JSON.stringify(calls));
        return true;
      });
    },
    settle(grant: ProxyReservation, callId: string, actual: number) {
      return store.transaction(async (tx) => {
        const key = rowKey(grant);
        const calls: Charges = JSON.parse((await tx.get("lease", key)) ?? "{}");
        const c = calls[JSON.stringify([grant.key, callId])];
        if (!c || !Number.isFinite(actual) || actual < 0 || actual > c.held) return false;
        if (c.actual !== undefined) return c.actual === actual;
        c.actual = actual;
        await tx.put("lease", key, JSON.stringify(calls));
        return true;
      });
    },
  };
}

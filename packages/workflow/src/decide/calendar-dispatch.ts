import { calendarDispatch, type DispatchCalendarProof } from "@agentrail/contracts";
import type { EffectRecord } from "../state.ts";
import { observeCalendar } from "../wait.ts";
import { requireOverride } from "./access.ts";
import { type DecisionContext, emit, Refused } from "./context.ts";
import { observationTime } from "./wait.ts";

/** Evaluate the pinned and current floors inside the effect-start transaction. The proof in
 * effect.started is both the fresh observation and the durable spend of the override. */
export function dispatchCalendar(
  m: DecisionContext,
  fx: EffectRecord,
): DispatchCalendarProof | false | undefined {
  const pinned = m.config.policy?.floors?.calendar_protection;
  const live = m.teamPolicy?.policy?.spec.floors?.calendar_protection;
  const classification = m.config.effectClasses?.[fx.effect];
  if ((pinned || live) && !classification) return false;
  const required = classification && pinned?.[classification];
  const latest = classification && live?.[classification];
  if (required && latest && required !== latest) return false;
  const calendar = latest || required;
  const wake = m.s.calendarWakes?.findLast(
    (w) =>
      (!calendar ? w.effect === fx.effect : w.evidence?.calendar === calendar) &&
      (w.stage.iteration === undefined || w.stage.iteration === fx.stage.iteration),
  );
  if (!calendar && !wake) return undefined;
  const name = calendar || wake?.evidence?.calendar;
  if (!wake || !name || (calendar && !fx.artifactHash)) return false;
  const scope = {
    runId: m.s.runId,
    stage: wake.stage,
    effect: fx.effect,
    planHash: fx.artifactHash ?? m.config.configDigest,
  };
  const evidence = observeCalendar(m.deps.calendars, name, observationTime(m));
  if (!evidence) return false;
  if (m.actor.kind === "system") emit(m, "wait.calendar_observed", { ...scope, evidence });
  const grant = m.s.overrides?.find((g) => g.payload.overrideId === wake.overrideId);
  let authorized = false;
  if (grant && !evidence.inWindow) {
    try {
      requireOverride(m, grant.actor);
      authorized = true;
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
    }
  }
  const check = calendarDispatch(
    name,
    scope,
    { ...scope, evidence },
    evidence.recordedAt,
    grant
      ? {
          grant,
          unused: !m.s.spentOverrides?.includes(grant.payload.overrideId),
          authorizedIndependentActor: authorized,
        }
      : undefined,
  );
  return check.ok
    ? {
        scope,
        evidence,
        ...(check.consumeOverrideId && { consumedOverrideId: check.consumeOverrideId }),
      }
    : false;
}

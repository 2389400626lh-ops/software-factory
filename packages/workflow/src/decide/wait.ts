import type {
  CalendarEffectScope,
  Role,
  StageInstance,
  WaitCompletedPayload,
  WaitStage,
} from "@agentrail/contracts";
import { parseDuration } from "@agentrail/gates";
import { digestOf } from "../canonical.ts";
import { evalCondition } from "../cel.ts";
import { executionStages, loopOutput } from "../loop.ts";
import { TERMINAL, type TimerRecord } from "../state.ts";
import { type ActiveWait, observeCalendar, type WaitCommand, waitScope } from "../wait.ts";
import { ownerOf, requireOverride } from "./access.ts";
import { stageCompleted } from "./artifacts.ts";
import {
  type DecisionContext,
  emit,
  iso,
  refuse,
  sameStage,
  scope,
  stageDef,
  stages,
} from "./context.ts";
import { setTimer, status } from "./status.ts";

const CHECK_MS = 60_000;
export const observationTime = (m: DecisionContext) => Math.max(m.now, m.waitClock?.time ?? 0);
const timerPrefix = (runId: string, stage: StageInstance) =>
  `wait:stage-wait:${digestOf({ runId, stage }).slice(7)}:`;

export function startWait(m: DecisionContext, def: WaitStage, instance: StageInstance) {
  const stage = m.s.loop ? { ...instance, iteration: m.s.loop.iteration } : instance;
  status(m, "running", { reason: "stage_started", stage });
  emit(m, "stage.started", { runId: m.s.runId, stage, kind: "wait" });
  const at = observationTime(m);
  if (m.actor.kind === "system") enter(m, def, stage, at);
  else setTimer(m, timerPrefix(m.s.runId, stage) + "enter", "wait", at, { stage });
}

function enter(m: DecisionContext, def: WaitStage, stage: StageInstance, at: number) {
  const elapsed = parseDuration(def.for ?? "") ?? Infinity;
  const limit = parseDuration(def.timeout ?? "") ?? Infinity;
  const deadline = at + Math.min(elapsed, limit);
  const owner = ownerOf(m);
  const prefix = timerPrefix(m.s.runId, stage);
  status(m, "awaiting_input", {
    reason: "stage_wait",
    stage,
    waiting: { owner, deadline: iso(deadline) },
  });
  emit(m, "wait.entered", {
    runId: m.s.runId,
    stage,
    entrySeq: (m.waitClock?.position ?? 0) + m.facts.length + 1,
    correlationKey: prefix + "signal",
    timerId: prefix + "deadline",
    deadline: iso(deadline),
    owner,
  });
  setTimer(m, prefix + "deadline", "wait", deadline, { stage });
  if (def.until) setTimer(m, prefix + "check:0", "wait", at, { stage });
}

function complete(
  m: DecisionContext,
  def: WaitStage,
  active: ActiveWait,
  resolution: WaitCompletedPayload["resolution"],
  evidence: Partial<
    Pick<WaitCompletedPayload, "evidence" | "overrideId" | "planHash" | "effect">
  > = {},
) {
  const stage = active.stage;
  const prefix = timerPrefix(m.s.runId, stage);
  for (const timer of Object.values(m.s.timers))
    if (timer.open && timer.timerId.startsWith(prefix))
      emit(m, "timer.canceled", { timerId: timer.timerId, reason: "wait_ended" });
  emit(m, "wait.completed", {
    runId: m.s.runId,
    stage,
    resolution,
    recordedAt: iso(observationTime(m)),
    ...evidence,
  });
  const failed = resolution === "timeout" && def.on_timeout !== "continue";
  stageCompleted(
    m,
    stage,
    failed ? "failed" : "succeeded",
    undefined,
    failed
      ? { code: "wait_expired", message: "The wait reached its recorded deadline." }
      : undefined,
  );
  if (failed)
    status(m, def.on_timeout === "expire" ? "expired" : "failed", {
      reason: "wait_expired",
      stage,
    });
  else m.advance(m, def.id);
}

function elapsed(m: DecisionContext, def: WaitStage, active: ActiveWait) {
  if (observationTime(m) < Date.parse(active.deadline)) return false;
  const duration = parseDuration(def.for ?? "") ?? Infinity;
  const limit = parseDuration(def.timeout ?? "") ?? Infinity;
  complete(m, def, active, def.for && duration <= limit ? "duration" : "timeout");
  return true;
}

function calendarTarget(
  m: DecisionContext,
  def: WaitStage,
  active: ActiveWait,
): CalendarEffectScope {
  const list = stages(m);
  const remaining = list.slice(list.findIndex((s) => s.id === def.id) + 1);
  const next = executionStages(remaining).filter((s) => s.kind === "effect");
  const target =
    next.find(
      (s) =>
        m.config.policy?.floors?.calendar_protection?.[
          m.config.effectClasses?.[s.effector] ?? ""
        ] === def.calendar,
    ) ?? next[0];
  const approval = Object.values(m.s.approvals).findLast((a) => a.status === "satisfied");
  const input = target?.input ?? approval?.bindsTo[0]?.name ?? "change";
  return {
    runId: m.s.runId,
    stage: active.stage,
    effect: target?.effector ?? "calendar.observe",
    planHash: loopOutput(m.s, input)?.hash ?? m.config.configDigest,
  };
}

function observe(m: DecisionContext, def: WaitStage, active: ActiveWait) {
  if (def.calendar) {
    const evidence = observeCalendar(m.deps.calendars, def.calendar, observationTime(m));
    if (!evidence) return;
    const target = calendarTarget(m, def, active);
    emit(m, "wait.calendar_observed", { ...target, evidence });
    const recorded = m.s.activeWait?.observation;
    if (!recorded) return;
    const condition = evalCondition(def.until ?? "", {
      shapes: { calendar: { in_window: "bool" } },
      bindings: { calendar: { in_window: recorded.evidence.inWindow } },
    });
    if (condition.ok && condition.value)
      complete(m, def, active, "calendar", {
        effect: recorded.effect,
        planHash: recorded.planHash,
        evidence: recorded.evidence,
      });
  } else if (def.until) {
    const result = evalCondition(def.until, waitScope(scope(m)));
    if (result.ok && result.value) complete(m, def, active, "condition");
  }
}

export function waitTimerFired(m: DecisionContext, timer: TimerRecord) {
  const { stage, timerId } = timer;
  if (
    m.actor.kind !== "system" ||
    timer.waitFiredId !== m.s.lastEventId ||
    m.key !== `fired:${timer.waitFiredId}` ||
    !stage ||
    TERMINAL.has(m.s.status) ||
    m.s.current.kind !== "wait" ||
    !sameStage(m.s.current.stage, stage)
  )
    return;
  const def = stageDef(m, stage.id);
  if (def?.kind !== "wait") return;
  const prefix = timerPrefix(m.s.runId, stage);
  if (timerId === prefix + "enter" && !m.s.activeWait)
    return enter(m, def, stage, Date.parse(timer.fireAt));
  const active = m.s.activeWait;
  if (!active || !sameStage(active.stage, stage)) return;
  const grant = m.s.overrides?.find((g) => g.payload.overrideId === active.grant);
  if (grant) {
    const { planHash, effect, evidence, overrideId } = grant.payload;
    return complete(m, def, active, "override", { planHash, effect, evidence, overrideId });
  }
  if (elapsed(m, def, active) || !timerId.startsWith(prefix + "check:")) return;
  observe(m, def, active);
  if (m.s.activeWait === undefined || !sameStage(m.s.activeWait.stage, stage)) return;
  const next = observationTime(m) + CHECK_MS;
  if (next < Date.parse(active.deadline))
    setTimer(m, prefix + "check:" + m.s.timerSeq, "wait", next, { stage });
}

export function handleWait(m: DecisionContext, cmd: WaitCommand) {
  const active = m.s?.activeWait;
  if (
    !active ||
    m.s.current.kind !== "wait" ||
    TERMINAL.has(m.s.status) ||
    !sameStage(active.stage, cmd.stage) ||
    active.grant
  )
    return refuse("not_applicable", "This wait has closed or belongs to another stage instance.");
  const def = stageDef(m, active.stage.id);
  if (def?.kind !== "wait") return refuse("not_applicable", "Unknown wait.");
  if (cmd.type === "wait_override") {
    if (m.actor.kind !== "user" || !def.calendar)
      return refuse("not_eligible", "A calendar override requires an authenticated user.");
    if (
      m.directory &&
      !(
        cmd.authenticatedBy && m.directory.canActAs?.(cmd.authenticatedBy, m.actor, "gates.operate")
      )
    )
      return refuse("not_eligible", "Calendar override identity is no longer authorized.");
    requireOverride(m, m.actor);
    const role: Role | undefined = m.directory
      ? m.directory.roles(m.actor).find((r) => r === "maintainer" || r === "admin")
      : "maintainer";
    const target = calendarTarget(m, def, active);
    const at = observationTime(m);
    const evidence = observeCalendar(m.deps.calendars, def.calendar, at);
    if (
      !role ||
      !evidence ||
      evidence.inWindow ||
      at >= Date.parse(active.deadline) ||
      !(Date.parse(cmd.expiresAt) > at) ||
      cmd.runId !== target.runId ||
      cmd.effect !== target.effect ||
      cmd.planHash !== target.planHash ||
      target.planHash === m.config.configDigest ||
      target.effect === "calendar.observe" ||
      !cmd.reason.trim() ||
      !cmd.incidentRef.trim() ||
      !cmd.overrideId.trim() ||
      m.s.overrides?.some((g) => g.payload.overrideId === cmd.overrideId)
    )
      return refuse(
        "stale_binding",
        "The override must identify this closed window, plan and effect and have a fresh grant id and expiry.",
      );
    emit(m, "wait.override_granted", {
      ...target,
      evidence,
      role,
      overrideId: cmd.overrideId,
      reason: cmd.reason,
      incidentRef: cmd.incidentRef,
      expiresAt: iso(Date.parse(cmd.expiresAt)),
      countsTowardQuorum: false,
    });
    setTimer(m, timerPrefix(m.s.runId, active.stage) + "grant", "wait", at, {
      stage: active.stage,
    });
    return;
  }
  if (m.actor.kind !== "system")
    return refuse("not_eligible", "Only authenticated coordinator observations can wake a wait.");
  if (elapsed(m, def, active)) return;
  if (cmd.type === "wait_observe") {
    if (!def.calendar) return refuse("not_applicable", "No calendar to observe.");
    return observe(m, def, active);
  }
  if (
    cmd.correlationKey !== active.correlationKey ||
    !cmd.deliveryId ||
    active.deliveries.includes(cmd.deliveryId) ||
    (def.event && def.event.type !== cmd.signalType) ||
    (!def.event && !def.until)
  )
    return refuse("not_applicable", "Unmatched or duplicate signal.");
  emit(m, "wait.signal_received", {
    runId: m.s.runId,
    stage: active.stage,
    correlationKey: active.correlationKey,
    deliveryId: cmd.deliveryId,
    signalType: cmd.signalType,
    recordedAt: iso(observationTime(m)),
    observationHash: digestOf(cmd.observation),
  });
  if (def.event) {
    const filter =
      def.event.when && evalCondition(def.event.when, waitScope(scope(m), cmd.observation));
    if (!filter || (filter.ok && filter.value)) complete(m, def, active, "signal");
  } else if (!def.calendar) observe(m, def, active);
}

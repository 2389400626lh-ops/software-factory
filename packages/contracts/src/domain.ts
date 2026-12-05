import type {
  ApprovalAutoApprovedPayload,
  ApprovalRequestedPayload,
  AuthorityFence,
  AutonomyFields,
  AutonomyFloors,
  AutonomyScope,
  BehavioralConfig,
  CalendarEffectScope,
  DecisionAuthoritySnapshot,
  EffectFencedPayload,
  FactoryEvent,
  HandoffBinding,
  LoopBranchIdentity,
  LoopStage,
  PolicyFloors,
  Sha256,
  Stage,
  WaitCalendarObservedPayload,
  WaitOverrideGrantedEvent,
} from "./generated/index.ts";
import { validateRef } from "./schemas.ts";

/** Use the coordinator's canonical JSON SHA-256 digest for both hash steps. */
export function autonomyScopeKey(
  scope: Omit<AutonomyScope, "behavioralConfigDigest">,
  config: BehavioralConfig,
  digest: (value: unknown) => Sha256,
): Sha256 {
  return digest({ ...scope, behavioralConfigDigest: digest(config) });
}

/** Applied after overlay resolution. The wire schema also reads older, uncapped loops. */
export function boundedLoop(stage: LoopStage): stage is LoopStage & { max_iterations: number } {
  return Number.isSafeInteger(stage.max_iterations) && (stage.max_iterations ?? 0) > 0;
}

/** All resource names must encode this tuple. A retry keeps the branch and changes attempt. */
export function loopBranchKeys(identity: LoopBranchIdentity) {
  if (!validateRef("domain.schema.json#/$defs/LoopBranchIdentity", identity).ok) {
    throw new RangeError("invalid loop branch identity");
  }
  const blackboard = `factory/${identity.runId}/${identity.loopId}/i${identity.iteration}`;
  const entry = `b${identity.branch}`;
  const branch = `${blackboard}/${entry}`;
  return {
    gitBranch: branch,
    sandboxKey: branch.replaceAll("/", "-"),
    leaseKey: branch,
    reservationKey: branch,
    blackboard,
    entry,
  };
}

/** Admission uses the intersection of capabilities advertised by all required readers/workers. */
export function checkCapabilities(required: readonly string[], supported: ReadonlySet<string>) {
  const unsupported = required.filter((name) => !supported.has(name));
  return unsupported.length ? { ok: false as const, unsupported } : { ok: true as const };
}

/** Byte counts refer to canonical UTF-8 JSON, checked before dereferencing an artifact. */
export function validHandoffBindings(inputs: readonly HandoffBinding[]): boolean {
  return (
    inputs.length <= 16 &&
    new Set(inputs.map((input) => input.name)).size === inputs.length &&
    inputs.every((input) => validateRef("events.schema.json#/$defs/HandoffBinding", input).ok) &&
    inputs.reduce((sum, input) => sum + input.sizeBytes, 0) <= 65536
  );
}

type ApprovalPayload = ApprovalRequestedPayload | ApprovalAutoApprovedPayload;

/** Use before constructing any approver-readable card or event, including historical requests. */
export function approverApprovalPayload<T extends ApprovalPayload>(payload: T) {
  const {
    authority: _authority,
    wouldAutoApprove: _legacy,
    ...visible
  } = payload as T & { wouldAutoApprove?: boolean };
  return visible;
}

/** Omit the optional snapshot as a unit so the redacted wire event still validates. */
export function approverRunEvent(event: FactoryEvent): FactoryEvent {
  switch (event.type) {
    case "approval.requested":
      return { ...event, payload: approverApprovalPayload(event.payload) };
    case "approval.auto_approved":
      return { ...event, payload: approverApprovalPayload(event.payload) };
    default:
      return event;
  }
}

/** Reducer and compiler use this on resolved repository settings. Team-only invariants
 * (zero high findings/false positives and finite backlog limits) come from the validated floor.
 */
export function meetsAutonomyFloors(settings: AutonomyFields, floor?: AutonomyFloors): boolean {
  const promote = settings.promote_when;
  if (
    !floor ||
    !validateRef("team-policy.schema.json#/$defs/AutonomyFloors", floor).ok ||
    !validateRef("workflow-template.schema.json#/$defs/AutonomyFields", settings).ok ||
    !promote ||
    promote.min_runs < floor.min_runs ||
    promote.reverts_14d === undefined ||
    promote.reverts_14d > floor.reverts_14d ||
    settings.audit_sample === undefined ||
    settings.audit_sample < floor.audit_sample ||
    !floor.demote_on.every((trigger) => settings.demote_on?.includes(trigger))
  )
    return false;
  const match = /^(>=|>)\s?(0(?:\.\d+)?|1(?:\.0+)?)$/.exec(promote.human_agreement ?? "");
  if (!match?.[2]) return false;
  // Compare the literal decimal to the threshold's shortest round-trip decimal.
  // Converting the workflow literal to Number could round a weaker threshold up.
  const [whole, fraction = ""] = match[2].split(".");
  const [mantissa, exponent = "0"] = String(floor.human_agreement.value).split("e");
  const [integer, digits = ""] = (mantissa ?? "0").split(".");
  const scale = digits.length - Number(exponent);
  const decimal = BigInt(`${whole}${fraction}`) * 10n ** BigInt(scale);
  const threshold = BigInt(`${integer}${digits}`) * 10n ** BigInt(fraction.length);
  return (
    decimal > threshold ||
    (decimal === threshold && (match[1] === ">" || floor.human_agreement.comparator === ">="))
  );
}

export type FencedHumanFallback = {
  status: "awaiting_human";
  artifactHash: Sha256;
  revokedApprovalId: string;
  humanApprovalId: string;
};

/** Derive the human request from the fenced fact itself so it retains the authorized hash. */
export function fencedHumanFallback(fact: EffectFencedPayload): FencedHumanFallback {
  return {
    status: "awaiting_human",
    artifactHash: fact.artifactHash,
    revokedApprovalId: fact.approvalId,
    humanApprovalId: fact.humanApprovalId,
  };
}

/** The absence of a recorded authority always requires a human at submission. */
export function matchesAutoFence(
  recorded: DecisionAuthoritySnapshot | undefined,
  live: AuthorityFence,
  switches: { teamActive: boolean; globalActive: boolean },
): boolean {
  return (
    !!recorded &&
    !switches.teamActive &&
    !switches.globalActive &&
    live.mode === "auto" &&
    recorded.mode === "auto" &&
    recorded.scopeKey === live.scopeKey &&
    recorded.epoch === live.epoch &&
    recorded.transitionId === live.transitionId &&
    recorded.transitionSeq === live.transitionSeq &&
    recorded.teamSwitchGen === live.teamSwitchGen &&
    recorded.globalSwitchGen === live.globalSwitchGen &&
    recorded.policyDigest === live.policyDigest &&
    recorded.shadowPrediction.wouldAutoApprove &&
    recorded.shadowPrediction.vetoes.length === 0
  );
}

/** Compile each stage list in execution order, including loop bodies. A conditional
 * wait or one whose timeout continues cannot guard a protected effect. */
export function unguardedCalendarEffects(
  stages: readonly Stage[],
  floors: PolicyFloors,
  /** Resolve the effect class from the trusted effector registry after overlays. */
  effectClass: (effector: string) => string | undefined,
): string[] {
  const calendars = floors.calendar_protection;
  if (!calendars) return [];
  const missing: string[] = [];
  const visit = (body: readonly Stage[], seen: Set<string>) => {
    for (const stage of body) {
      if (
        stage.kind === "wait" &&
        !stage.when &&
        stage.calendar &&
        stage.until === "calendar.in_window" &&
        stage.on_timeout !== "continue"
      )
        seen.add(stage.calendar);
      if (stage.kind === "loop") visit(stage.body, new Set(seen));
      if (stage.kind === "effect") {
        const classification = effectClass(stage.effector);
        if (
          !classification ||
          (Object.hasOwn(calendars, classification) &&
            !seen.has(calendars[classification] as string))
        )
          missing.push(stage.id);
      }
    }
  };
  visit(stages, new Set());
  return missing;
}

function sameCalendarScope(a: CalendarEffectScope, b: CalendarEffectScope): boolean {
  return (
    a.runId === b.runId &&
    a.effect === b.effect &&
    a.planHash === b.planHash &&
    a.stage.id === b.stage.id &&
    a.stage.attempt === b.stage.attempt &&
    a.stage.branch === b.stage.branch &&
    a.stage.iteration === b.stage.iteration
  );
}

/** At submission, use a newly recorded observation of the required calendar. Look up
 * the grant in the authority journal and recheck the actor's current directory identity
 * and role. Atomically consume the returned id with submission or refuse on conflict. */
export function calendarDispatch(
  requiredCalendar: string,
  scope: CalendarEffectScope,
  observed: WaitCalendarObservedPayload,
  submissionTime: string,
  override?: {
    grant: WaitOverrideGrantedEvent;
    unused: boolean;
    authorizedIndependentActor: boolean;
  },
): { ok: true; consumeOverrideId?: string } | { ok: false } {
  const observation = observed.evidence;
  if (
    !sameCalendarScope(scope, observed) ||
    observation.recordedAt !== submissionTime ||
    observation.calendar !== requiredCalendar
  )
    return { ok: false };
  if (observation.inWindow) return { ok: true };
  if (!override?.unused || !override.authorizedIndependentActor) return { ok: false };
  const { grant } = override;
  const p = grant.payload;
  const observedMs = Date.parse(observation.recordedAt);
  if (
    grant.actor.kind === "user" &&
    sameCalendarScope(p, scope) &&
    p.evidence.calendar === requiredCalendar &&
    p.evidence.calendarVersion === observation.calendarVersion &&
    observedMs >= Date.parse(p.evidence.recordedAt) &&
    observedMs < Date.parse(p.expiresAt)
  ) {
    return { ok: true, consumeOverrideId: p.overrideId };
  }
  return { ok: false };
}

import type {
  DirectoryAuthentication,
  EventEnvelope,
  Principal,
  StageInstance,
} from "@agentrail/contracts";
import type { ControlRef, ControlView } from "../contract.ts";
import { leaseStreamOf } from "../fanout.ts";
import { agentAttempts, type RunView } from "../state.ts";
import { requireSteerer } from "./access.ts";
import { budgetOf } from "./budget.ts";
import { type DecisionContext, emit, refuse, samePrincipal } from "./context.ts";

export type ControlHold = Omit<ControlView, "state"> & {
  state: ControlView["state"] | "closed";
  stage: StageInstance;
  createdAt: string;
  proof: DirectoryAuthentication;
  cursor: number;
  seq: number;
  pending?: { digest: string; dispatched: boolean; chunk: number; bytes: number };
  acknowledged?: string[];
  restored?: boolean;
  resumed?: boolean;
  disposition?: "resume" | "submit";
  reason?: string;
};
export type ControlOperation =
  | { op: "take"; proof: DirectoryAuthentication; holder: Principal; cap: number }
  | { op: "heartbeat" | "paused"; proof: DirectoryAuthentication }
  | { op: "command"; proof: DirectoryAuthentication; digest: string }
  | { op: "dispatch"; seq: number }
  | { op: "output"; seq: number; chunk: number; size: number; digest: string }
  | { op: "done"; seq: number; exitCode: number; digest: string }
  | {
      op: "close";
      proof?: DirectoryAuthentication;
      reason: "resume" | "submit" | "expired" | "revoked" | "failed";
    }
  | { op: "quiesced" | "resumed" | "restored" | "lost" };
export type ControlBody = {
  type: "control";
  ref: ControlRef;
  operation: ControlOperation;
  artifact?: import("../dispatch/control.ts").AuditArtifact;
};

export function activeControl(view: RunView, leaseId: string) {
  const h = view.control;
  return h?.leaseId === leaseId && h.state !== "closed" ? h : undefined;
}

function authorized(m: DecisionContext, holder: Principal, proof: DirectoryAuthentication) {
  return (
    holder.kind === "user" &&
    !!m.directory &&
    (m.directory.canActAs?.(proof, holder, "runs.act_any") ||
      m.directory.canActAs?.(proof, holder, "runs.act_own", { requester: m.s.workItem.requester }))
  );
}

function released(m: DecisionContext, h: ControlHold, reason: string) {
  const ref = { controlId: h.controlId, leaseId: h.leaseId, stage: h.stage, runId: m.s.runId };
  if (h.pending) emit(m, "session.command_incomplete", { ...ref, seq: h.seq, reason });
  emit(m, "session.control_released", { ...ref, holder: h.holder, reason });
}
export function decideControl(m: DecisionContext, body: ControlBody) {
  const { ref, operation: o } = body;
  if (o.op === "lost") {
    const h = m.s.control;
    if (
      m.actor.kind !== "system" ||
      m.actor.component !== "scheduler" ||
      h?.controlId !== ref.controlId ||
      h.leaseId !== ref.leaseId ||
      h.state !== "closing" ||
      h.reason !== "lease_lost"
    )
      return refuse("not_applicable", "No lost hold to close.");
    released(m, h, "lease_lost");
    return;
  }
  const attempt = agentAttempts(m.s).find(
    (a) => a.phase === "leased" && a.lease?.leaseId === ref.leaseId,
  );
  if (!attempt || m.s.status !== "running")
    return refuse("stale_fence", "The attempt is no longer running.");
  const row = m.leases?.get(leaseStreamOf(m.s.runId, attempt.stage));
  if (
    !row ||
    row.holder !== attempt.lease?.worker ||
    !ref.leaseId.endsWith(`:g${row.generation}e${row.epoch}`) ||
    row.expires <= m.now
  )
    return refuse("stale_fence", "The attempt lease ended.");
  const facts = { ...ref, runId: m.s.runId, stage: attempt.stage };
  const h = m.s.control;
  if (o.op === "take") {
    if (
      (h && (h.state !== "closed" || (h.leaseId === ref.leaseId && !h.resumed))) ||
      !samePrincipal(o.holder, m.actor.kind === "user" ? m.actor : undefined) ||
      !authorized(m, o.holder, o.proof)
    )
      return refuse("not_eligible", "Control is unavailable.");
    requireSteerer(m, o.holder);
    const budget = budgetOf(m);
    if (budget.exceeded) return refuse("not_applicable", "The attempt budget is exhausted.");
    const budgetEnd =
      budget.limitMs === undefined ? Infinity : m.now + budget.limitMs - budget.elapsedMs;
    const maxExpiresAt = Math.min(m.now + 900_000, o.cap, budgetEnd);
    if (!(maxExpiresAt > m.now)) return refuse("stale_fence", "The attempt deadline passed.");
    emit(m, "session.control_requested", {
      ...facts,
      holder: o.holder,
      proof: o.proof,
      maxExpiresAt,
      expiresAt: Math.min(row.expires, maxExpiresAt, m.now + 60_000),
    });
    return;
  }
  if (
    (o.op === "restored" || (o.op === "resumed" && h?.restored)) &&
    h?.controlId === ref.controlId &&
    h.leaseId === ref.leaseId &&
    h.state === "closed" &&
    h.disposition === "resume" &&
    !h.resumed &&
    h.reason !== "failed" &&
    h.reason !== "lease_lost"
  ) {
    emit(m, o.op === "restored" ? "session.control_restored" : "session.control_resumed", facts);
    return;
  }
  if (!h || h.controlId !== ref.controlId || h.leaseId !== ref.leaseId || h.state === "closed")
    return refuse("not_applicable", "This control session ended.");
  const expired = m.now >= h.expiresAt;
  const allowed = authorized(m, h.holder, h.proof);
  if (
    "proof" in o &&
    o.proof &&
    (m.actor.kind !== "user" ||
      !samePrincipal(m.actor, h.holder) ||
      !authorized(m, h.holder, o.proof))
  )
    return refuse("not_eligible", "Only the authorized holder may act.");
  if (o.op === "close") {
    if (
      h.state === "closing" ||
      (!o.proof &&
        !(
          (o.reason === "expired" && expired) ||
          (o.reason === "revoked" && !allowed) ||
          o.reason === "failed"
        ))
    )
      return refuse("not_applicable", "Control is already closing or the release is inapplicable.");
    emit(m, "session.control_closing", { ...facts, reason: o.reason });
    return;
  }
  if (o.op === "quiesced" && h.state === "closing") {
    released(m, h, h.reason ?? "failed");
    return;
  }
  if (expired || !allowed)
    return refuse("not_eligible", "The human hold expired or authority was revoked.");
  function audit() {
    const a = body.artifact;
    if (
      !a ||
      a.runId !== m.s.runId ||
      a.stage.id !== attempt?.stage.id ||
      a.stage.attempt !== attempt.stage.attempt ||
      a.stage.branch !== attempt.stage.branch ||
      a.stage.iteration !== attempt.stage.iteration ||
      a.kind !== "control/transcript" ||
      a.slot !== "control_transcript" ||
      a.sensitivity !== "restricted" ||
      !("digest" in o) ||
      a.blob.sha256 !== o.digest
    )
      refuse("not_applicable", "Restricted control evidence is required.");
    m.facts.push({
      type: "artifact.recorded",
      typeVersion: 2,
      payload: a as unknown as import("@agentrail/core").Json,
    });
  }
  switch (o.op) {
    case "paused":
      if (h.state !== "pausing") break;
      emit(m, "session.control_taken", {
        ...facts,
        holder: h.holder,
        maxExpiresAt: h.maxExpiresAt,
      });
      return;
    case "heartbeat":
      if (h.state === "closing") break;
      emit(m, "session.control_renewed", {
        ...facts,
        expiresAt: Math.min(row.expires, h.maxExpiresAt, m.now + 60_000),
      });
      return;
    case "command":
      if (
        h.state !== "held" ||
        h.pending ||
        !m.s.contributors?.some((c) => samePrincipal(c, h.holder))
      )
        break;
      emit(m, "session.command_admitted", {
        ...facts,
        holder: h.holder,
        seq: h.seq + 1,
        digest: o.digest,
      });
      audit();
      return;
    case "dispatch":
      if (h.state !== "held" || h.seq !== o.seq || !h.pending || h.pending.dispatched) break;
      emit(m, "session.command_dispatched", { ...facts, seq: o.seq });
      return;
    case "output":
    case "done":
      if (h.state !== "held" || h.seq !== o.seq || !h.pending?.dispatched) break;
      if (
        o.op === "output" &&
        (o.chunk !== h.pending.chunk + 1 ||
          !Number.isSafeInteger(o.size) ||
          o.size < 1 ||
          o.size > 16384 ||
          h.pending.bytes + o.size > 1048576)
      )
        break;
      emit(m, "session.command_acknowledged", { ...facts, ...o });
      audit();
      return;
  }
  refuse("not_applicable", "The control session no longer expects this operation.");
}

/** Called on the reducer's working copy. Command bytes never enter the run projection. */
export function foldControl(s: RunView, e: EventEnvelope) {
  const p = e.payload as ControlHold & { digest: string; op: string; chunk: number; size: number };
  if (
    e.type === "session.control_taken" &&
    e.actor.kind === "user" &&
    samePrincipal(e.actor, p.holder)
  ) {
    const people = s.contributors ?? [];
    if (!people.some((c) => samePrincipal(c, p.holder))) s.contributors = [...people, p.holder];
  }
  if (e.type === "session.control_requested") {
    s.control = {
      leaseId: p.leaseId,
      controlId: p.controlId,
      holder: p.holder,
      stage: p.stage,
      createdAt: e.occurredAt,
      proof: p.proof,
      state: "pausing",
      cursor: (s.control?.cursor ?? 0) + 1,
      seq: 0,
      expiresAt: p.expiresAt,
      maxExpiresAt: p.maxExpiresAt,
    };
    return;
  }
  const h = s.control;
  if (!h || h.controlId !== p.controlId || h.leaseId !== p.leaseId) return;
  switch (e.type) {
    case "session.control_restored":
      h.restored = true;
      break;
    case "session.control_resumed":
      h.resumed = true;
      break;
    case "session.control_taken":
      h.state = "held";
      break;
    case "session.control_renewed":
      h.expiresAt = p.expiresAt;
      break;
    case "session.command_admitted":
      h.seq = p.seq;
      h.pending = { digest: p.digest, dispatched: false, chunk: 0, bytes: 0 };
      h.cursor++;
      break;
    case "session.command_dispatched":
      if (h.pending) h.pending.dispatched = true;
      break;
    case "session.command_acknowledged":
      h.acknowledged ??= [];
      h.acknowledged.push(p.digest);
      if (p.op === "done") delete h.pending;
      else if (h.pending) {
        h.pending.chunk = p.chunk;
        h.pending.bytes += p.size;
      }
      break;
    case "session.control_lost":
    case "session.control_closing":
      h.state = "closing";
      h.reason = p.reason ?? "failed";
      h.disposition = p.reason === "submit" ? "submit" : "resume";
      h.cursor++;
      break;
    case "session.control_released":
      h.state = "closed";
      if (p.reason) h.reason = p.reason;
      h.cursor++;
      delete h.pending;
      break;
  }
}

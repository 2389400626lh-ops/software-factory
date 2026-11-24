import { isDeepStrictEqual } from "node:util";
import {
  type EventEnvelope,
  type EventId,
  type FactoryEvent,
  formatEventId,
  type RunStatusChangedEvent,
  type RunStatusChangedPayload,
  validate,
} from "@agentrail/contracts";
import type { Command, Input } from "./catalog.ts";
import { previewTransition } from "./machine.ts";
import { type Run, terminals } from "./state.ts";

export type CatalogSnapshot = { run: Run; lastEventId: EventId };
type CatalogEnvelope = Omit<EventEnvelope, "type" | "typeVersion" | "payload" | "causationId">;
type CatalogDecision =
  | { kind: "event"; event: RunStatusChangedEvent; snapshot: CatalogSnapshot }
  | { kind: "rejected" }
  | { kind: "catalog_gap" }
  | { kind: "invalid_event" };

function describeStatusChange(
  command: Command,
): Pick<RunStatusChangedPayload, "reason" | "detail"> | null {
  switch (command.type) {
    case "start":
    case "provisioned":
    case "rollback_completed":
    case "retry":
    case "take_over":
    case "cancel":
    case "timer_fired":
    case "pause":
    case "resume":
      return { reason: command.type };
    case "guide":
      return { reason: command.type, detail: command.message };
    case "reject":
    case "no_op":
    case "fail":
      return { reason: command.type, detail: command.reason };
    case "block":
      return command.reason === "budget_exceeded" ? { reason: command.reason } : null;
    default:
      return null;
  }
}

function restoreCommand({ reason, detail }: RunStatusChangedPayload): Command | null {
  switch (reason) {
    case "start":
    case "provisioned":
    case "rollback_completed":
    case "retry":
    case "take_over":
    case "cancel":
    case "timer_fired":
    case "pause":
    case "resume":
      return { type: reason };
    case "guide":
      return detail === undefined ? null : { type: reason, message: detail };
    case "reject":
    case "no_op":
    case "fail":
      return detail === undefined ? null : { type: reason, reason: detail };
    case "budget_exceeded":
      return { type: "block", reason };
    default:
      return null;
  }
}

function hasConsistentId({ id, node, seq }: CatalogEnvelope) {
  try {
    return id === formatEventId(node, seq);
  } catch {
    return false;
  }
}

/**
 * Seal a supported transition using identity and time supplied by the event writer.
 * The causal predecessor is the revision the command was decided against.
 */
export function decideCatalog(
  request: Omit<Input, "at">,
  snapshot: CatalogSnapshot,
  envelope: CatalogEnvelope,
): CatalogDecision {
  const { run, lastEventId } = snapshot;
  const { actor } = envelope;
  if (actor.kind === "agent") return { kind: "rejected" };
  const next = previewTransition(request, run, actor, Date.parse(envelope.occurredAt));
  if (!next) return { kind: "rejected" };
  const description = describeStatusChange(request.command);
  if (
    !description ||
    (["awaiting_approval", "awaiting_input", "blocked", "paused", "stalled"].includes(
      next.status,
    ) &&
      next.wait?.owner !== "requester")
  )
    return { kind: "catalog_gap" };
  const from = run.status;
  if (terminals.some((terminal) => terminal === from)) return { kind: "rejected" };
  const deadline = new Date(next.wait?.owner === "requester" ? next.wait.deadline : 0);
  if (!Number.isFinite(deadline.getTime())) return { kind: "invalid_event" };
  // previewTransition has rejected terminal sources. This narrows the catalog's source type.
  const payload: RunStatusChangedPayload = {
    runId: run.config.runId,
    from: from as RunStatusChangedPayload["from"],
    to: next.status,
    ...description,
    ...(next.wait?.owner === "requester"
      ? {
          waiting: {
            owner: { kind: "user", id: run.config.requester },
            deadline: deadline.toISOString(),
          },
        }
      : {}),
    ...(request.command.type === "block" ? { blocked: {} } : {}),
  };
  const event = {
    ...envelope,
    actor,
    causationId: lastEventId,
    type: "run.status_changed",
    typeVersion: 1,
    payload,
  } satisfies RunStatusChangedEvent;
  return envelope.id !== lastEventId &&
    envelope.stream === `run:${payload.runId}` &&
    hasConsistentId(envelope) &&
    validate("Event", event).ok
    ? { kind: "event", event, snapshot: { run: next, lastEventId: event.id } }
    : { kind: "invalid_event" };
}

/** Fold a catalog fact only against the snapshot it was derived from. */
export function reduceCatalog(snapshot: CatalogSnapshot, event: FactoryEvent): CatalogSnapshot {
  if (
    event.type !== "run.status_changed" ||
    event.causationId !== snapshot.lastEventId ||
    !validate("Event", event).ok
  )
    return snapshot;
  const command = restoreCommand(event.payload);
  if (!command) return snapshot;
  const request = { command, revision: snapshot.run.revision };
  const { type: _type, typeVersion: _version, payload, causationId: _cause, ...envelope } = event;
  const result = decideCatalog(request, snapshot, envelope);
  if (result.kind !== "event" || !isDeepStrictEqual(payload, result.event.payload)) return snapshot;
  return result.snapshot;
}

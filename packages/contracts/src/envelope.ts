/**
 * The event envelope shared by every package that writes or reads the event log.
 *
 * Owned by P0-00 (foundation). P0-01 writes the matching JSON Schema
 * (`schemas/v1beta1/event-envelope.schema.json`) and P0-02 stores it. A change
 * here is a contract change: propose it in your task report rather than editing
 * this file from another task's branch.
 *
 * See docs/architecture-plan.md §5.2 (coordinator internals) and §5.9 (peer sync).
 */

/** The node (a laptop, a peer, or the hosted coordinator) that appended an event. */
export type NodeId = string;

/**
 * Globally unique event ID: `<nodeId>:<seq>`, where `seq` is that node's
 * monotonically increasing counter starting at 1. Ingesting the same ID twice
 * is a no-op, which is what makes peer sync idempotent.
 */
export type EventId = `${NodeId}:${number}`;

/** Who caused an event. Agents act under a run; effectors act under an approval. */
export type Actor =
  | { readonly kind: "user"; readonly id: string }
  | { readonly kind: "agent"; readonly runId: string; readonly harness: string }
  | { readonly kind: "system"; readonly component: string }
  | { readonly kind: "effector"; readonly name: string; readonly approvalId: string };

export interface EventEnvelope<TType extends string = string, TPayload = unknown> {
  readonly id: EventId;
  readonly node: NodeId;
  readonly seq: number;
  /**
   * Hybrid logical clock, encoded so that plain string comparison gives causal
   * order across nodes. The encoding is defined by P0-02 (`packages/core`).
   */
  readonly hlc: string;
  /** Dotted event type from the event catalog, e.g. `run.created`. */
  readonly type: TType;
  /** Version of this event type's payload schema. */
  readonly typeVersion: number;
  /** The aggregate this event belongs to, e.g. `run:r_8f2c` or `work_item:w_12`. */
  readonly stream: string;
  readonly actor: Actor;
  /** Wall-clock time at the writer, RFC 3339. Informational; ordering uses `hlc`. */
  readonly occurredAt: string;
  /** The event that directly caused this one. */
  readonly causationId?: EventId;
  /** Groups every event that stems from one external trigger. */
  readonly correlationId?: string;
  readonly payload: TPayload;
}

const EVENT_ID = /^(?<node>[A-Za-z0-9][A-Za-z0-9_.-]{0,62}):(?<seq>[1-9][0-9]{0,15})$/;

export function formatEventId(node: NodeId, seq: number): EventId {
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new RangeError(`seq must be a positive safe integer, got ${seq}`);
  }
  const id = `${node}:${seq}` as const;
  if (!EVENT_ID.test(id)) {
    throw new RangeError(`invalid node id: ${JSON.stringify(node)}`);
  }
  return id;
}

export function parseEventId(id: string): { node: NodeId; seq: number } {
  const match = EVENT_ID.exec(id);
  if (!match?.groups) {
    throw new RangeError(`invalid event id: ${JSON.stringify(id)}`);
  }
  const seq = Number(match.groups.seq);
  if (!Number.isSafeInteger(seq)) {
    throw new RangeError(`event seq out of range: ${JSON.stringify(id)}`);
  }
  return { node: match.groups.node as NodeId, seq };
}

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { EventEnvelope as GeneratedEnvelope } from "../src/generated/event-envelope.ts";
import {
  type Actor,
  type EventEnvelope,
  formatEventId,
  parseEventId,
  validate,
  validateRef,
} from "../src/index.ts";

// envelope.ts is the contract and the schema must match it exactly. These two functions
// compile only while each type is assignable to the other, so adding, removing, renaming or
// retyping a field on either side fails `bun run typecheck`.
export const toGenerated = (envelope: EventEnvelope): GeneratedEnvelope => envelope;
export const fromGenerated = (envelope: GeneratedEnvelope): EventEnvelope => envelope;

const envelope: EventEnvelope = {
  id: formatEventId("laptop-a", 42),
  node: "laptop-a",
  seq: 42,
  hlc: "001795424405000:0000:laptop-a",
  type: "run.created",
  typeVersion: 1,
  stream: "run:r_8f2c",
  actor: { kind: "system", component: "interpreter" },
  occurredAt: "2026-11-23T09:00:05.000Z",
  payload: { anything: ["goes", 1, null] },
};
const without = (key: keyof EventEnvelope): unknown => {
  const { [key]: _removed, ...rest } = envelope;
  return rest;
};
const eventIdMatches = (id: string): boolean =>
  validateRef("event-envelope.schema.json#/$defs/EventId", id).ok;
const parses = (id: string): boolean => {
  try {
    parseEventId(id);
    return true;
  } catch {
    return false;
  }
};

describe("event-envelope.schema.json", () => {
  it("accepts an envelope with and without the optional fields", () => {
    expect(validate("EventEnvelope", envelope).ok).toBe(true);
    const full: EventEnvelope = {
      ...envelope,
      causationId: "laptop-a:41",
      correlationId: "delivery-1",
    };
    expect(validate("EventEnvelope", full).ok).toBe(true);
  });

  it("requires exactly the fields envelope.ts requires", () => {
    const required: Array<keyof EventEnvelope> = [
      "id",
      "node",
      "seq",
      "hlc",
      "type",
      "typeVersion",
      "stream",
      "actor",
      "occurredAt",
      "payload",
    ];
    for (const key of required) {
      const result = validate("EventEnvelope", without(key));
      expect(result.ok ? [] : result.errors.map((error) => error.params.missingProperty)).toEqual([
        key,
      ]);
    }
    const extra = validate("EventEnvelope", { ...envelope, tenant: "acme" });
    expect(extra.ok ? [] : extra.errors.map((error) => error.keyword)).toEqual([
      "additionalProperties",
    ]);
  });

  it("accepts each actor kind and nothing else", () => {
    const actors: Actor[] = [
      { kind: "user", id: "alice" },
      { kind: "agent", runId: "r_8f2c", harness: "claude-code" },
      { kind: "system", component: "timers" },
      { kind: "effector", name: "github.merge_pull_request", approvalId: "ap_01" },
    ];
    for (const actor of actors) {
      expect(validate("EventEnvelope", { ...envelope, actor }).ok).toBe(true);
    }
    for (const actor of [
      { kind: "robot", id: "x" },
      { kind: "user" },
      { kind: "agent", runId: "r_8f2c" },
      { kind: "user", id: "alice", harness: "claude-code" },
      { kind: "effector", name: "github.merge_pull_request" },
    ]) {
      expect(validate("EventEnvelope", { ...envelope, actor }).ok).toBe(false);
    }
  });

  it("rejects ids and sequence numbers formatEventId would refuse", () => {
    for (const bad of [
      { id: "laptop-a:01" },
      { id: "bad:node:1" },
      { id: "laptop-a" },
      { seq: 0 },
      { seq: 1.5 },
      { seq: Number.MAX_SAFE_INTEGER + 1 },
      { node: "bad:node" },
      { occurredAt: "yesterday" },
      { typeVersion: 0 },
    ]) {
      expect(validate("EventEnvelope", { ...envelope, ...bad }).ok, JSON.stringify(bad)).toBe(
        false,
      );
    }
  });

  it("agrees with parseEventId on what an event id is", () => {
    const node = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/);
    const seq = fc.oneof(
      fc.integer({ min: 1, max: 1_000_000 }),
      fc.maxSafeInteger().filter((n) => n > 0),
    );
    const noise = fc.constantFrom("", ":", "0", " ", "-", "_", ".", "é", "\n", "01");
    const candidate = fc.oneof(
      fc.tuple(node, seq).map(([n, s]) => `${n}:${s}`),
      fc.tuple(node, noise, fc.nat(), noise).map(([n, a, s, b]) => `${n}${a}:${b}${s}`),
      fc.string(),
    );
    fc.assert(
      fc.property(candidate, (id) => {
        // parseEventId also refuses a 16-digit seq above the safe range; the envelope's
        // `seq` maximum covers that case, so the pattern alone does not have to.
        const digits = /:([0-9]{16})$/.exec(id)?.[1];
        fc.pre(digits === undefined || Number.isSafeInteger(Number(digits)));
        expect(eventIdMatches(id)).toBe(parses(id));
      }),
      { numRuns: 500 },
    );
  });

  it("formats ids the schema accepts", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/),
        fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
        (node, seq) => {
          const id = formatEventId(node, seq);
          expect(validate("EventEnvelope", { ...envelope, id, node, seq }).ok).toBe(true);
        },
      ),
      { numRuns: 200 },
    );
  });
});

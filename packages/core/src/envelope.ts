import type { EventEnvelope } from "@agentrail/contracts";
import { formatEventId } from "@agentrail/contracts";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { validClock } from "./clock.ts";

const string = { type: "string", minLength: 1 };
export const object = (
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const actor = (kind: string, fields: string[]) =>
  object({ kind: { const: kind }, ...Object.fromEntries(fields.map((k) => [k, string])) });
const id = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}:[1-9][0-9]{0,15}$" };
export const eventIdSchema = id;
export const nodeIdSchema = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$" };
export const actorSchema = {
  oneOf: [
    actor("system", ["component"]),
    actor("user", ["id"]),
    actor("agent", ["runId", "harness"]),
    actor("effector", ["name", "approvalId"]),
  ],
};
const ajv = new Ajv();
addFormats(ajv);
const validate = ajv.compile(
  object(
    {
      id,
      node: string,
      seq: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      hlc: string,
      type: string,
      typeVersion: { type: "integer", minimum: 1 },
      stream: string,
      actor: actorSchema,
      occurredAt: { type: "string", format: "date-time" },
      causationId: id,
      correlationId: string,
      payload: {},
    },
    ["id", "node", "seq", "hlc", "type", "typeVersion", "stream", "actor", "occurredAt", "payload"],
  ),
);
export function validEnvelope(value: unknown): value is EventEnvelope {
  if (!validate(value)) return false;
  const e = value as unknown as EventEnvelope;
  return validClock(e.hlc, e.node) && e.id === formatEventId(e.node, e.seq);
}

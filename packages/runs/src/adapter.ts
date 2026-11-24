import type { Actor, EventEnvelope } from "@agentrail/contracts";
import { eventNames, type Input, inputSchema, type Recorded } from "./catalog.ts";
import { decide, reduce } from "./machine.ts";
import type { Run } from "./state.ts";

const runStream = (stream: string) => stream.startsWith("run:") && stream.length > 4;
function matches(stream: string, input: Input) {
  return input.command.type !== "create" || stream === `run:${input.command.config.runId}`;
}
function parse(event: EventEnvelope): Recorded | null {
  if (!runStream(event.stream) || (event.typeVersion !== 1 && event.typeVersion !== 2)) return null;
  const parsed = inputSchema.safeParse(event.payload);
  if (!parsed.success || !matches(event.stream, parsed.data)) return null;
  const type = eventNames[parsed.data.command.type];
  return event.type === type
    ? { type, typeVersion: event.typeVersion, actor: event.actor, payload: parsed.data }
    : null;
}
export const runDomain = {
  workerCommand(cmd: { body: Omit<Input, "at">; actor: Actor }) {
    return (
      cmd.actor.kind === "system" &&
      ["provisioned", "stage_completed", "ask", "submit", "branch_completed", "no_op"].includes(
        cmd.body.command?.type,
      )
    );
  },
  projections: {
    runs: {
      perStream: true,
      appliesTo: (event: EventEnvelope) =>
        runStream(event.stream) &&
        event.type !== "effect.succeeded" &&
        event.type !== "effect.result_invalid",
      initial: null as Run | null,
      reduce(current: Run | null, event: EventEnvelope): Run | null {
        const record = parse(event);
        return record ? reduce(current, record) : current;
      },
    },
  },
  decide(
    cmd: { body: Omit<Input, "at">; stream: string; actor: Actor },
    state: { runs: Run | null },
    now: number,
  ) {
    if (!runStream(cmd.stream)) return [];
    const parsed = inputSchema.safeParse({ ...cmd.body, at: now });
    return parsed.success && matches(cmd.stream, parsed.data)
      ? decide(parsed.data, state.runs, cmd.actor, now)
      : [];
  },
  accepts(event: EventEnvelope) {
    return parse(event) !== null;
  },
};

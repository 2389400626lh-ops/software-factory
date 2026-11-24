// Provisional structural adapter to P0-02 Domain<Input, { runs: Record<string,Run> }>.
// The engine owns transactions, event identity and fencing. Actor is authenticated
// envelope metadata. Never take identity or an effect capability from the body.
import type { Actor, EventEnvelope } from "@agentrail/contracts";
import { eventNames, type Input, inputSchema, type Recorded } from "./catalog.ts";
import { decide, reduce } from "./machine.ts";
import type { Run } from "./state.ts";

type Runs = Record<string, Run>;
const runStream = (stream: string) => stream.startsWith("run:") && stream.length > 4;
function matches(stream: string, input: Input) {
  return input.command.type !== "create" || stream === `run:${input.command.config.runId}`;
}
function parse(event: EventEnvelope): Recorded | null {
  if (!runStream(event.stream) || event.typeVersion !== 1) return null;
  const parsed = inputSchema.safeParse(event.payload);
  if (!parsed.success || !matches(event.stream, parsed.data)) return null;
  const type = eventNames[parsed.data.command.type];
  return event.type === type
    ? { type, typeVersion: 1, actor: event.actor, payload: parsed.data }
    : null;
}
export const runDomain = {
  projections: {
    runs: {
      initial: {} as Runs,
      reduce(runs: Runs, event: EventEnvelope): Runs {
        const record = parse(event);
        if (!record) return runs;
        const current = runs[event.stream] ?? null;
        const next = reduce(current, record);
        return next && next !== current ? { ...runs, [event.stream]: next } : runs;
      },
    },
  },
  decide(cmd: { body: Input; stream: string; actor: Actor }, state: { runs: Runs }) {
    if (!runStream(cmd.stream)) return [];
    const parsed = inputSchema.safeParse(cmd.body);
    return parsed.success && matches(cmd.stream, parsed.data)
      ? decide(parsed.data, state.runs[cmd.stream] ?? null, cmd.actor)
      : [];
  },
  accepts(event: EventEnvelope) {
    return parse(event) !== null;
  },
};

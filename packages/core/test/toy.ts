import type { Command, Domain } from "../src/index.ts";

type Views = { total: number; trail: string[] };
export const toy: Domain<number, Views> = {
  workerCommand: () => true,
  acceptsPeer: (e) => e.type === "toy.add",
  accepts(e) {
    return (
      e.typeVersion === 1 &&
      (e.type === "toy.add"
        ? Number.isSafeInteger(e.payload)
        : e.type === "toy.alarm" && e.payload === null)
    );
  },
  projections: {
    total: {
      initial: 0,
      reduce: (sum, e) => (e.type === "toy.add" ? sum + Number(e.payload) : sum),
    },
    trail: { initial: [], reduce: (trail, e) => [...trail, `${e.id} ${e.type}`] },
  },
  decide(cmd, state) {
    return cmd.body === 0
      ? []
      : [{ type: "toy.add", typeVersion: 1, payload: state.total < 0 ? -cmd.body : cmd.body }];
  },
  intents(e) {
    if (e.type !== "toy.add") return {};
    return {
      effects: [{ key: `send-${e.id}`, request: e.payload as number }],
      timers: [
        {
          key: `alarm-${e.id}`,
          due: 200,
          event: { type: "toy.alarm", typeVersion: 1, payload: null },
        },
      ],
    };
  },
};
export function command(key: string, body: number): Command<number> {
  return {
    key,
    stream: "counter",
    actor: { kind: "user", id: "test-user" },
    correlationId: "test-trigger",
    body,
  };
}

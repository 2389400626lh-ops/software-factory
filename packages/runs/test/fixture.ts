import type { Actor } from "@agentrail/contracts";
import {
  type Artifact,
  type Command,
  type Config,
  decide,
  type Recorded,
  type Run,
  reduce,
} from "../src/index.ts";
export const sys: Actor = { kind: "system", component: "coordinator" };
export const user = (id: string): Actor => ({ kind: "user", id });
export const artifact = (hash = "a", patchId: string | null = "patch"): Artifact => ({
  hash,
  patchId,
  lastPusher: "author",
});
export const config: Config = {
  runId: "example",
  requester: "alice",
  starter: "alice",
  agent: "bot",
  approvers: ["bob", "carol"],
  overrideActors: ["carol"],
  gates: [{ id: "tests", enforcement: "hard_mandatory" }],
  liveGates: [{ id: "ci", enforcement: "hard_mandatory" }],
  waitMs: 100,
};
export function driver(overrides: Partial<Config> = {}) {
  let state: Run | null = null;
  const log: Recorded[] = [];
  function attempt(
    command: Command,
    actor: Actor = sys,
    at = (state?.at ?? 0) + 1,
    revision = state?.revision ?? 0,
  ) {
    const events = decide({ command, revision }, state, actor, at);
    for (const event of events) {
      const fact = { ...event, actor };
      log.push(fact);
      state = reduce(state, fact);
    }
    return events.length;
  }
  function send(command: Command, actor: Actor = sys) {
    if (!attempt(command, actor)) throw Error(`Rejected ${command.type} in ${state?.status}`);
  }
  send({ type: "create", config: { ...config, ...overrides } });
  return {
    get s(): Run {
      if (!state) throw Error("run missing");
      return state;
    },
    log,
    attempt,
    send,
    triage() {
      send({ type: "start" });
      send({ type: "provisioned" });
    },
    run() {
      this.triage();
      send({ type: "stage_completed", stage: "triage", risk: "low" });
    },
    verify() {
      this.run();
      send({ type: "submit", artifact: artifact() });
    },
    pass(hash = "a") {
      send({ type: "gate_result", gate: "tests", hash, result: { kind: "pass" } });
      send({ type: "finish_verification", hash });
    },
    effect(hash = "a") {
      send(
        { type: "apply", hash },
        { kind: "effector", name: "merge", approvalId: this.s.approvalId ?? "" },
      );
    },
  };
}

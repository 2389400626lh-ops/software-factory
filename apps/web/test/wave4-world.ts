/**
 * A Wave 4 world for the tests (not a test file): the team demo's agent runs, Wave 4 runs included,
 * behind the fake server with the Wave 4 stores, and an HTTP client acting as one directory person.
 */
import type { MeResponse, Role } from "@agentrail/contracts";
import { createDemoBackend } from "../src/data/demo/backend.ts";
import { demoRuns, type Log, phase2Runs } from "../src/data/demo/scenarios.ts";
import { demoRoles } from "../src/data/demo/team.ts";
import { wave4Runs } from "../src/data/demo/wave4.ts";
import {
  createDemoPolicy,
  demoBudgets,
  demoFindings,
  withDemoGroups,
} from "../src/data/demo/wave4-team.ts";
import { AGENT_CAPABILITIES, createHttpClient, type HttpClient } from "../src/data/http-client.ts";
import { actionsOf } from "../src/model/access.ts";
import { exampleLedger } from "./contract-fixtures.ts";
import { FakeEventSource, type FakeState, fakeFetch, manualTimers } from "./fake-server.ts";
import { NOW } from "./helpers.ts";

export const NAMES: Record<string, string> = {
  u_avery: "Avery Lin",
  u_priya: "Priya Nair",
  u_marco: "Marco Rossi",
  u_jun: "Jun Kato",
  u_sam: "Sam Okafor",
};

/** `GET me` for a demo person in team mode, with their roles expanded into `can`. */
export const meAs = (id: string, roles: Role[] = demoRoles(id)): MeResponse => ({
  kind: "user",
  id,
  displayName: NAMES[id] ?? id,
  mode: "team",
  roles,
  can: [...actionsOf(roles)],
  via: "tailnet",
});

/** Solo mode: GET me names the owner, with no team. */
export const SOLO_OWNER: MeResponse = { kind: "user", id: "u_avery", displayName: "Avery Lin" };

export function wave4State(me: MeResponse, team = me.mode === "team"): FakeState {
  const log: Log = { next: 1 };
  const agent = createDemoBackend({
    now: () => NOW,
    log,
    runs: [...demoRuns(NOW, log), ...phase2Runs(NOW, log), ...wave4Runs(NOW, log)],
  });
  return {
    health: {
      ok: true,
      version: "0.4.0-test",
      mode: "local",
      capabilities: ["agents", "verify"],
      ...(team ? { node: { id: "coord", role: "coordinator", epoch: 1 } } : {}),
    },
    me,
    runs: [],
    details: new Map(),
    inbox: [],
    ledger: team ? withDemoGroups(exampleLedger) : exampleLedger,
    events: [],
    agent,
    ...(team
      ? {
          team: {
            directory: { view: "public", owner: "u_avery", users: [], groups: [] } as never,
            nodes: [],
            policy: createDemoPolicy(() => NOW),
            budgets: demoBudgets(NOW),
            findings: demoFindings(true),
          },
        }
      : {}),
  };
}

export type World = {
  client: HttpClient;
  server: ReturnType<typeof fakeFetch>;
  state: FakeState;
  timers: ReturnType<typeof manualTimers>;
};

/** An HTTP client over the fake server, as `me`, with timers the test advances. */
export function world(me: MeResponse, state: FakeState = wave4State(me)): World {
  const server = fakeFetch(state);
  const timers = manualTimers();
  let n = 0;
  const client = createHttpClient({
    fetch: server.fetch,
    EventSource: FakeEventSource,
    me,
    capabilities: AGENT_CAPABILITIES,
    newKey: () => `key-${++n}`,
    timers: timers.timers,
    backoff: { initialMs: 500, maxMs: 30_000, random: () => 0.5 },
  });
  return { client, server, state, timers };
}

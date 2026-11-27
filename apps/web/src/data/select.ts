/**
 * Which client the app runs on:
 *
 * - `?data=fixtures` in the URL: the seeded demo data, always.
 * - otherwise, same-origin HTTP API v0 when a server answers `/api/v0/health` (served by
 *   `factory up`, or through the Vite dev proxy to one);
 * - a server that answers but refuses who we are (no `factory login` session, a replica still
 *   copying history), at its first request (`health`) or its second (`me`): that, with what to
 *   do, never the demo data in its place;
 * - otherwise the demo data, with the reason shown next to the "demo data" badge.
 *
 * The demo is solo, like Phase 1. `&team=1` makes it a team (roles, the directory, nodes), and
 * `&node=replica` or `&node=copying` makes it a read replica, stale or still copying history.
 */
import type { AccessError, HealthResponse } from "@agentrail/contracts";
import { connectHttpClient, type FetchLike, type HttpClient } from "./http-client.ts";
import type { EventSourceFactory, Timers } from "./sse.ts";

export type Selection =
  | { source: "api"; client: HttpClient; health: HealthResponse; version: string }
  | { source: "fixtures"; reason: string }
  | { source: "refused"; reason: string; health?: HealthResponse; access: AccessError };

export type SelectEnv = {
  /** location.search */
  search: string;
  /** "" for same origin */
  baseUrl?: string;
  fetch: FetchLike;
  EventSource: EventSourceFactory | undefined;
  timers?: Timers;
  timeoutMs?: number;
};

export const wantsFixtures = (search: string): boolean =>
  new URLSearchParams(search).get("data") === "fixtures";

/** What the demo plays: solo (the default), a team, and the node the demo answers as. */
export type FixtureMode = { team: boolean; node?: "replica" | "copying" };

export function fixtureMode(search: string): FixtureMode {
  const q = new URLSearchParams(search);
  const node = q.get("node");
  const team = q.get("team") === "1" || node === "replica" || node === "copying";
  return node === "replica" || node === "copying" ? { team, node } : { team };
}

export async function selectClient(env: SelectEnv): Promise<Selection> {
  if (wantsFixtures(env.search)) return { source: "fixtures", reason: "?data=fixtures is set" };
  if (env.EventSource === undefined)
    return { source: "fixtures", reason: "this browser has no EventSource" };
  const r = await connectHttpClient({
    ...(env.baseUrl !== undefined ? { baseUrl: env.baseUrl } : {}),
    fetch: env.fetch,
    EventSource: env.EventSource,
    ...(env.timers ? { timers: env.timers } : {}),
    ...(env.timeoutMs !== undefined ? { timeoutMs: env.timeoutMs } : {}),
  });
  if (!r.ok && r.refused)
    return {
      source: "refused",
      reason: r.error,
      ...(r.refused.health ? { health: r.refused.health } : {}),
      access: r.refused.access,
    };
  if (!r.ok) return { source: "fixtures", reason: `no factory server answered: ${r.error}` };
  return { source: "api", client: r.client, health: r.health, version: r.health.version };
}

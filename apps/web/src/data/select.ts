/**
 * Which client the app runs on:
 *
 * - `?data=fixtures` in the URL: the seeded demo data, always.
 * - otherwise, same-origin HTTP API v0 when a server answers `/api/v0/health` (served by
 *   `factory up`, or through the Vite dev proxy to one);
 * - otherwise the demo data, with the reason shown next to the "demo data" badge.
 */
import type { FactoryClient } from "./client.ts";
import { connectHttpClient, type FetchLike } from "./http-client.ts";
import type { EventSourceFactory, Timers } from "./sse.ts";

export type Selection =
  | { source: "api"; client: FactoryClient; version: string }
  | { source: "fixtures"; reason: string };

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
  if (!r.ok) return { source: "fixtures", reason: `no factory server answered: ${r.error}` };
  return { source: "api", client: r.client, version: r.health.version };
}

/**
 * The menu bar's "Needs you" count and the notifications, from `GET /api/v0/inbox`, kept
 * current by `GET /api/v0/events`.
 *
 * The app re-reads the inbox whenever an event arrives instead of deriving the inbox from
 * events itself: the server owns that projection (packages/server/src/projection.ts), and the
 * web app does the same ("subscribers refetch"). Snapshot, then stream: each snapshot's
 * `x-factory-event-head` is where the stream resumes, so nothing falls between the two.
 */
import type { API_ROUTES, EVENT_HEAD_HEADER, InboxItem, NodeView } from "@agentrail/contracts";

// Values copied from the contract, checked against it at compile time. Importing them as values
// would pull the contracts package's schema loader into the app bundle.
const INBOX_ROUTE: (typeof API_ROUTES)["inbox"] = "/api/v0/inbox";
const EVENTS_ROUTE: (typeof API_ROUTES)["events"] = "/api/v0/events";
const HEAD_HEADER: typeof EVENT_HEAD_HEADER = "x-factory-event-head";

import type { Transport } from "./auth.ts";
import { sseParser } from "./sse.ts";

export interface InboxUpdate {
  /** Items that need the owner (`mine`): what the menu bar counts. */
  count: number;
  mine: InboxItem[];
  /** Items that weren't in the previous snapshot. Empty for the first snapshot. */
  added: InboxItem[];
}

/**
 * Counts the owner's items and finds new ones. The first snapshot only sets the baseline, so
 * opening the app doesn't replay a notification for everything already waiting.
 */
export function inboxTracker() {
  let seen: Set<string> | undefined;
  return {
    update(items: readonly InboxItem[]): InboxUpdate {
      const mine = items.filter((item) => item.mine);
      const before = seen;
      const added = before ? mine.filter((item) => !before.has(item.id)) : [];
      seen = new Set(mine.map((item) => item.id));
      return { count: mine.length, mine, added };
    },
    /** Forget the baseline (for a different engine whose items are all new to us). */
    reset() {
      seen = undefined;
    },
  };
}

export type WatchState =
  | "connecting"
  | "live"
  | "retrying"
  | "auth-required"
  | "forbidden"
  | "no-workspace"
  | "copying"
  | "stopped";

export interface WatchOptions {
  /** The engine's origin, such as http://127.0.0.1:7347. */
  baseUrl: string;
  fetch?: typeof fetch;
  transport?: Transport;
  headers?: RequestInit["headers"];
  /** Enables health and identity checks at connection and while the stream is quiet. */
  onHealth?: (node: NodeView | undefined) => void;
  healthIntervalMs?: number;
  onUpdate: (update: InboxUpdate) => void;
  onState?: (state: WatchState, detail?: string) => void;
  /** Events closer together than this cause one re-read (default 250 ms). */
  coalesceMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** Defaults to Math.random; tests pin it. */
  random?: () => number;
}

export interface InboxWatch {
  stop(): void;
  /** Resolves after the next snapshot has been read and reported. */
  refresh(): Promise<void>;
}

function isInbox(value: unknown): value is InboxItem[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as InboxItem).id === "string" &&
        typeof (item as InboxItem).mine === "boolean",
    )
  );
}

/** Watches one engine's inbox until stopped, reconnecting with backoff. */
export function watchInbox(options: WatchOptions): InboxWatch {
  const doFetch = options.transport ?? options.fetch ?? fetch;
  const coalesceMs = options.coalesceMs ?? 250;
  const minBackoff = options.minBackoffMs ?? 500;
  const maxBackoff = options.maxBackoffMs ?? 30_000;
  const random = options.random ?? Math.random;
  const tracker = inboxTracker();
  const abort = new AbortController();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading: Promise<void> | undefined;
  let again = false;
  const setState = (state: WatchState, detail?: string) => {
    if (!stopped || state === "stopped") options.onState?.(state, detail);
  };

  let cycle = new AbortController();
  let failure: WatchState = "retrying";

  async function get(
    url: URL,
    signal: AbortSignal,
    extra?: Record<string, string>,
    optional = false,
  ) {
    const headers = new Headers(options.headers);
    for (const [name, value] of Object.entries(extra ?? {})) headers.set(name, value);
    const requestSignal =
      extra?.accept === "text/event-stream"
        ? signal
        : AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const res = await doFetch(url, { headers, signal: requestSignal, redirect: "error" });
    if (res.ok || (optional && res.status === 404)) return res;
    let state: WatchState = "retrying";
    if (res.status === 401) state = "auth-required";
    if (res.status === 403) state = "forbidden";
    if (res.status === 409) {
      const body = await res.json().catch(() => null);
      if (typeof body === "object" && body && "code" in body && body.code === "no_workspace")
        state = "no-workspace";
    } else if (res.status === 503) {
      const body = await res.json().catch(() => null);
      if (typeof body === "object" && body && "code" in body && body.code === "replica_syncing")
        state = "copying";
    } else await res.body?.cancel();
    if (!signal.aborted) failure = state;
    throw new Error(`HTTP ${res.status}`);
  }

  async function health(signal: AbortSignal) {
    const res = await get(new URL("/api/v0/health", options.baseUrl), signal);
    const body = (await res.json()) as { node?: NodeView };
    const node = body.node;
    if (
      node !== undefined &&
      (!node ||
        !["solo", "coordinator", "replica"].includes(node.role) ||
        (node.lagCommits !== undefined && !Number.isSafeInteger(node.lagCommits)))
    )
      throw new Error("Invalid node health");
    if (!signal.aborted) options.onHealth?.(node);
    if (signal.aborted) return;
    const me = await get(new URL("/api/v0/me", options.baseUrl), signal, undefined, true);
    await me.body?.cancel();
  }

  async function snapshot(signal: AbortSignal): Promise<string | null> {
    const res = await get(new URL(INBOX_ROUTE, options.baseUrl), signal);
    const body: unknown = await res.json();
    if (!isInbox(body)) throw new Error("GET inbox: not an inbox");
    if (!signal.aborted && !stopped) options.onUpdate(tracker.update(body));
    return res.headers.get(HEAD_HEADER);
  }

  /** Re-reads the inbox, at most one read at a time; a request during a read runs after it. */
  function refresh(): Promise<void> {
    if (reading) {
      again = true;
      return reading;
    }
    const current = cycle;
    reading = (async () => {
      try {
        do {
          again = false;
          await snapshot(current.signal);
        } while (again && !current.signal.aborted);
      } catch (error) {
        current.abort();
        throw error;
      } finally {
        reading = undefined;
      }
    })();
    return reading;
  }

  function scheduleRefresh() {
    if (timer || stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      refresh().catch(() => undefined); // the stream's own failure handling reconnects
    }, coalesceMs);
  }

  /** Follows the event stream from `head` until it ends. */
  async function follow(head: string | null) {
    const url = new URL(EVENTS_ROUTE, options.baseUrl);
    const headers: Record<string, string> = { accept: "text/event-stream" };
    if (head) headers["last-event-id"] = head;
    const signal = cycle.signal;
    const res = await get(url, signal, headers);
    if (!res.ok || !res.body) throw new Error(`GET events: ${res.status}`);
    setState("live");
    const parser = sseParser();
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    // Stopping ends the read at once. A network fetch's body fails when its signal aborts, but a
    // body that doesn't watch the signal (an in-process server, a proxy) would keep delivering
    // keepalives, and this loop would read them forever.
    const cancel = () => {
      reader.cancel().catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!signal.aborted && parser.feed(decoder.decode(value, { stream: true })).length > 0)
          scheduleRefresh();
      }
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  (async () => {
    let attempt = 0;
    while (!stopped) {
      if (attempt === 0 || failure === "retrying")
        setState(attempt === 0 ? "connecting" : "retrying");
      cycle = new AbortController();
      failure = "retrying";
      let poll: ReturnType<typeof setTimeout> | undefined;
      const current = cycle;
      const pollHealth = async () => {
        await health(current.signal);
        if (!current.signal.aborted)
          poll = setTimeout(() => {
            pollHealth().catch(() => current.abort());
          }, options.healthIntervalMs ?? 15_000);
      };
      let connectedAt = 0;
      try {
        if (options.onHealth) await pollHealth();
        const head = await snapshot(current.signal);
        connectedAt = Date.now();
        await follow(head);
        if (current.signal.aborted) throw new Error();
      } catch {
        if (stopped) break;
        setState(failure);
      } finally {
        current.abort();
        if (poll) clearTimeout(poll);
        if (timer) clearTimeout(timer);
        timer = undefined;
        await reading?.catch(() => {});
      }
      if (stopped) break;
      // A connection that lasted a while resets the backoff.
      attempt = connectedAt && Date.now() - connectedAt > 10_000 ? 1 : attempt + 1;
      const base = Math.min(maxBackoff, minBackoff * 2 ** (attempt - 1));
      const wait = base * (0.8 + 0.4 * random());
      await new Promise<void>((resolve) => {
        const finish = () => {
          abort.signal.removeEventListener("abort", finish);
          clearTimeout(t);
          resolve();
        };
        const t = setTimeout(finish, wait);
        abort.signal.addEventListener("abort", finish, { once: true });
      });
    }
    setState("stopped");
  })();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearTimeout(timer);
      cycle.abort();
      abort.abort();
    },
    refresh,
  };
}

/**
 * The menu bar's "Needs you" count and the notifications, from `GET /api/v0/inbox`, kept
 * current by `GET /api/v0/events`.
 *
 * The app re-reads the inbox whenever an event arrives instead of deriving the inbox from
 * events itself: the server owns that projection (packages/server/src/projection.ts), and the
 * web app does the same ("subscribers refetch"). Snapshot, then stream: each snapshot's
 * `x-factory-event-head` is where the stream resumes, so nothing falls between the two.
 */
import type { API_ROUTES, EVENT_HEAD_HEADER, InboxItem } from "@agentrail/contracts";

// Values copied from the contract, checked against it at compile time. Importing them as values
// would pull the contracts package's schema loader into the app bundle.
const INBOX_ROUTE: (typeof API_ROUTES)["inbox"] = "/api/v0/inbox";
const EVENTS_ROUTE: (typeof API_ROUTES)["events"] = "/api/v0/events";
const HEAD_HEADER: typeof EVENT_HEAD_HEADER = "x-factory-event-head";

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

export type WatchState = "connecting" | "live" | "retrying" | "stopped";

export interface WatchOptions {
  /** The engine's origin, such as http://127.0.0.1:7347. */
  baseUrl: string;
  fetch?: typeof fetch;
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
  const doFetch = options.fetch ?? fetch;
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

  /** Reads the inbox once; returns the snapshot's event head. */
  async function snapshot(): Promise<string | null> {
    const res = await doFetch(new URL(INBOX_ROUTE, options.baseUrl), { signal: abort.signal });
    if (!res.ok) throw new Error(`GET inbox: ${res.status}`);
    const body: unknown = await res.json();
    if (!isInbox(body)) throw new Error("GET inbox: not an inbox");
    if (!stopped) options.onUpdate(tracker.update(body));
    return res.headers.get(HEAD_HEADER);
  }

  /** Re-reads the inbox, at most one read at a time; a request during a read runs after it. */
  function refresh(): Promise<void> {
    if (reading) {
      again = true;
      return reading;
    }
    reading = (async () => {
      try {
        do {
          again = false;
          await snapshot();
        } while (again && !stopped);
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
    const res = await doFetch(url, { headers, signal: abort.signal });
    if (res.status === 410) return; // the log no longer has `head`: take a new snapshot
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
    abort.signal.addEventListener("abort", cancel, { once: true });
    try {
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        if (parser.feed(decoder.decode(value, { stream: true })).length > 0) scheduleRefresh();
      }
    } finally {
      abort.signal.removeEventListener("abort", cancel);
    }
  }

  (async () => {
    let attempt = 0;
    while (!stopped) {
      setState(attempt === 0 ? "connecting" : "retrying");
      let connectedAt = 0;
      try {
        const head = await snapshot();
        connectedAt = Date.now();
        await follow(head);
      } catch (error) {
        if (stopped) break;
        setState("retrying", String((error as Error)?.message ?? error));
      }
      if (stopped) break;
      // A connection that lasted a while resets the backoff.
      attempt = connectedAt && Date.now() - connectedAt > 10_000 ? 1 : attempt + 1;
      const base = Math.min(maxBackoff, minBackoff * 2 ** (attempt - 1));
      const wait = base * (0.8 + 0.4 * random());
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, wait);
        abort.signal.addEventListener("abort", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    setState("stopped");
  })();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearTimeout(timer);
      abort.abort();
    },
    refresh,
  };
}

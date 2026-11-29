/**
 * A resilient server-sent-events stream for API v0 (`/events`, `/runs/:id/events`).
 *
 * - Reconnects with exponential backoff and jitter when the stream drops.
 * - Resumes where it left off. While the browser's EventSource retries on its own, it sends the
 *   `Last-Event-ID` header itself (the contract's way). When the EventSource gives up (readyState
 *   CLOSED, e.g. after an HTTP error), a new one can't set that header, so the URL carries the
 *   last id as `?lastEventId=` (see the report: a contract addition we ask for).
 * - Never delivers an event twice: event ids are `<node>:<seq>` and each node's seq only grows in
 *   log order, so anything at or below a node's high-water mark is a replay and is dropped. This
 *   holds even if a server ignores the resume position and replays from the start.
 *
 * EventSource and the timers are injected, so tests drive every step without a browser.
 */

/** The parts of the browser's EventSource this module uses. */
export interface EventSourceLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: string; lastEventId: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  addEventListener(type: string, listener: () => void): void;
  close(): void;
}

export type EventSourceFactory = new (url: string) => EventSourceLike;

export const CONNECTING = 0;
export const OPEN = 1;
export const CLOSED = 2;

export type Timers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export const realTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
};

export type Backoff = {
  initialMs: number;
  maxMs: number;
  /** 0..1, for jitter; injected so tests are deterministic */
  random: () => number;
};

export const DEFAULT_BACKOFF: Backoff = { initialMs: 500, maxMs: 30_000, random: Math.random };

/** Delay before reconnect attempt `n` (0-based): exponential, capped, with ±20% jitter. */
export function backoffDelay(n: number, b: Backoff): number {
  const exp = Math.min(b.maxMs, b.initialMs * 2 ** n);
  return Math.round(exp * (0.8 + 0.4 * b.random()));
}

export type StreamState = "connecting" | "live" | "reconnecting" | "offline";

export type StreamMessage = { id: string; data: string };

export type StreamOptions = {
  url: string;
  EventSource: EventSourceFactory;
  timers?: Timers;
  backoff?: Backoff;
  /** Resume after this event id from the first connection on */
  lastEventId?: string;
  /** A named terminal event closes this subscription, including native reconnects. */
  terminal?: { event: string; onEnd(): void };
  onMessage: (m: StreamMessage) => void;
  onState?: (s: StreamState) => void;
  /** After a reconnect: events may be missing if the server could not resume, so refetch */
  onResync?: () => void;
  /** Consecutive failures before the state reads "offline" (it keeps retrying) */
  offlineAfter?: number;
  /** Errors the browser may retry by itself before this module takes over */
  nativeRetries?: number;
  /**
   * A fresh resume position, from a new snapshot. The server answers 410 to an id its log no
   * longer holds, and an EventSource can't tell that from any other HTTP error, so after
   * `refreshAfter` reconnects in a row that never opened, the stream asks for a new position
   * instead of retrying the old one forever. The reconnect then reports `onResync`, so
   * consumers reload the snapshot the new position belongs to.
   */
  refreshCursor?: () => Promise<string | undefined>;
  /** Consecutive reconnects that never opened before `refreshCursor` is asked (default 2) */
  refreshAfter?: number;
};

export type EventStream = {
  close(): void;
  state(): StreamState;
  lastEventId(): string | undefined;
};

/** `<node>:<seq>` → [node, seq]; anything else → undefined (such ids are never deduplicated). */
export function splitEventId(id: string): [string, number] | undefined {
  const at = id.lastIndexOf(":");
  if (at <= 0) return undefined;
  const seq = Number(id.slice(at + 1));
  return Number.isSafeInteger(seq) && seq > 0 ? [id.slice(0, at), seq] : undefined;
}

export function withLastEventId(url: string, id: string | undefined): string {
  if (id === undefined) return url;
  return `${url}${url.includes("?") ? "&" : "?"}lastEventId=${encodeURIComponent(id)}`;
}

export function openEventStream(opts: StreamOptions): EventStream {
  const timers = opts.timers ?? realTimers;
  const backoff = opts.backoff ?? DEFAULT_BACKOFF;
  const offlineAfter = opts.offlineAfter ?? 5;
  const nativeRetries = opts.nativeRetries ?? 2;
  const refreshAfter = opts.refreshAfter ?? 2;
  const highWater = new Map<string, number>();
  let last: string | undefined;
  const resumeFrom = (id: string | undefined) => {
    last = id;
    highWater.clear();
    const parts = id === undefined ? undefined : splitEventId(id);
    if (parts) highWater.set(parts[0], parts[1]);
  };
  resumeFrom(opts.lastEventId);
  /** Reconnects by this module since the stream last opened */
  let unopened = 0;
  /** Counts openings, so a cursor fetched during one outage isn't applied after it ended */
  let openings = 0;
  let cursorReplaced = false;
  let es: EventSourceLike | null = null;
  let timer: unknown = null;
  let failures = 0;
  let nativeErrors = 0;
  let everOpened = false;
  let closed = false;
  let state: StreamState = "connecting";

  const setState = (s: StreamState) => {
    if (s === state) return;
    state = s;
    opts.onState?.(s);
  };

  const isReplay = (id: string): boolean => {
    const parts = splitEventId(id);
    if (!parts) return false;
    const [node, seq] = parts;
    const seen = highWater.get(node);
    if (seen !== undefined && seq <= seen) return true;
    highWater.set(node, seq);
    return false;
  };

  let refreshing = false;
  const reconnect = () => {
    timer = null;
    if (closed) return;
    unopened++;
    const refresh = opts.refreshCursor;
    if (refresh && unopened >= refreshAfter && !refreshing) {
      // In the background, so the backoff schedule stays as it is: the next reconnect uses
      // the fresh position, unless the stream opened in the meantime.
      refreshing = true;
      const opened = openings;
      refresh().then(
        (id) => {
          refreshing = false;
          if (closed || opened !== openings || id === undefined) return;
          resumeFrom(id);
          // The snapshot the consumers hold may predate the new position: have them reload.
          cursorReplaced = true;
        },
        () => {
          refreshing = false;
        },
      );
    }
    connect();
  };

  function close() {
    closed = true;
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
    es?.close();
    es = null;
  }

  const connect = () => {
    timer = null;
    if (closed) return;
    nativeErrors = 0;
    const source = new opts.EventSource(withLastEventId(opts.url, last));
    es = source;
    const terminal = opts.terminal;
    if (terminal) {
      source.addEventListener(terminal.event, () => {
        if (es !== source) return;
        close();
        terminal.onEnd();
      });
    }
    source.onopen = () => {
      if (es !== source) return;
      const resumed = everOpened || cursorReplaced;
      cursorReplaced = false;
      everOpened = true;
      failures = 0;
      unopened = 0;
      openings++;
      nativeErrors = 0;
      setState("live");
      if (resumed) opts.onResync?.();
    };
    source.onmessage = (ev) => {
      if (es !== source) return;
      const id = ev.lastEventId;
      if (id && isReplay(id)) return;
      if (id) last = id;
      opts.onMessage({ id, data: ev.data });
    };
    source.onerror = () => {
      if (es !== source || closed) return;
      // The browser retries by itself while readyState is CONNECTING, sending Last-Event-ID
      if (source.readyState === CONNECTING && nativeErrors < nativeRetries) {
        nativeErrors++;
        failures++;
        setState(failures >= offlineAfter ? "offline" : "reconnecting");
        return;
      }
      source.close();
      es = null;
      const delay = backoffDelay(failures, backoff);
      failures++;
      setState(failures >= offlineAfter ? "offline" : "reconnecting");
      timer = timers.setTimeout(reconnect, delay);
    };
  };

  connect();

  return {
    close,
    state: () => state,
    lastEventId: () => last,
  };
}

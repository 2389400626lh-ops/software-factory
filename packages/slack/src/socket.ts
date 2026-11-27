/**
 * Slack Socket Mode client (https://docs.slack.dev/apis/events-api/using-socket-mode/).
 *
 * - It asks `apps.connections.open` for a WebSocket URL, connects with the global `WebSocket`
 *   (Node 24 and Bun both have it), and waits for `hello`.
 * - Each envelope (`envelope_id`, `type`, `payload`, `accepts_response_payload`) goes to `handle`,
 *   and is acknowledged (`{ envelope_id, payload? }`) only when `handle` says so: after intake has
 *   recorded the delivery, or after the coordinator has decided the action. Slack retries an
 *   envelope that isn't acknowledged within 3 s, and intake's durable admission and the
 *   coordinator's action keys make the retry land once. An acknowledgement later than
 *   `ackDeadlineMs` is still sent, and reported as late.
 * - A `disconnect` message (`warning`, `refresh_requested`) opens a new connection at once; the
 *   old one is closed once the new one says `hello` and its envelopes are answered.
 *   `link_disabled` (Socket Mode turned off) stops the client. A dropped socket, a failed
 *   `apps.connections.open` or a missing `hello` reconnects with exponential backoff and jitter;
 *   an auth error that retrying can't fix stops it.
 */
import { type Clock, systemClock } from "./clock.ts";
import { PERMANENT_AUTH_ERRORS, type SlackApiResult } from "./web-api.ts";

export type Envelope = {
  envelope_id: string;
  /** `events_api`, `slash_commands` or `interactive`. Others are acknowledged and dropped. */
  type: string;
  payload: Record<string, unknown>;
  accepts_response_payload: boolean;
  /** Sent by Slack on redeliveries (not in the Socket Mode guide; treated as informational). */
  retry_attempt?: number;
  retry_reason?: string;
};

export type AckDecision =
  | { ack: true; payload?: Record<string, unknown> }
  /** Leave it unacknowledged so Slack redelivers it: intake or the coordinator failed. */
  | { ack: false; reason: string };

export type SocketModeEvent =
  | { kind: "connecting"; attempt: number }
  | { kind: "connected"; numConnections?: number }
  | { kind: "disconnect_requested"; reason: string }
  | { kind: "closed"; code: number }
  | { kind: "retry_scheduled"; delayMs: number; reason: string }
  | { kind: "acked"; envelopeId: string; elapsedMs: number; late: boolean }
  | { kind: "not_acked"; envelopeId: string; reason: string }
  | { kind: "dropped"; reason: string }
  | { kind: "stopped"; reason: string };

/** The part of the WHATWG WebSocket the client uses. */
export type WebSocketLike = {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "close" | "error", listener: (event: Event) => void): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
};

export type SocketModeOptions = {
  openConnection: () => Promise<SlackApiResult<string>>;
  handle: (envelope: Envelope, receivedAt: number) => Promise<AckDecision>;
  clock?: Clock;
  /** In [0, 1), for backoff jitter. */
  random?: () => number;
  webSocket?: (url: string) => WebSocketLike;
  /** Slack's limit is 3 s. */
  ackDeadlineMs?: number;
  /** How long to wait for `hello` after the socket opens. Default 30 s. */
  helloTimeoutMs?: number;
  backoff?: { baseMs?: number; maxMs?: number };
  /** Envelopes handled at once; more are left for Slack to redeliver. Default 64. */
  maxInFlight?: number;
  onEvent?: (event: SocketModeEvent) => void;
};

export interface SocketModeClient {
  start(): void;
  /** Closes every connection and waits for envelopes being handled. */
  stop(): Promise<void>;
  /** Resolves when no envelope is being handled. */
  idle(): Promise<void>;
  readonly connected: boolean;
}

const OPEN = 1;

type Connection = {
  socket: WebSocketLike;
  hello: boolean;
  retiring: boolean;
  closed: boolean;
  inFlight: number;
  helloTimer?: unknown;
};

function loopback(host: string) {
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

/** `wss:` always; `ws:` only on loopback, for tests. */
export function socketUrlAllowed(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "wss:" || (parsed.protocol === "ws:" && loopback(parsed.hostname));
  } catch {
    return false;
  }
}

function parseEnvelope(data: unknown): { envelope?: Envelope; control?: Record<string, unknown> } {
  if (typeof data !== "string" || data.length > 4_000_000) return {};
  let message: unknown;
  try {
    message = JSON.parse(data);
  } catch {
    return {};
  }
  if (!message || typeof message !== "object" || Array.isArray(message)) return {};
  const m = message as Record<string, unknown>;
  if (typeof m.envelope_id !== "string" || !m.envelope_id.length) return { control: m };
  const payload = m.payload;
  return {
    envelope: {
      envelope_id: m.envelope_id,
      type: typeof m.type === "string" ? m.type : "",
      payload:
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : {},
      accepts_response_payload: m.accepts_response_payload === true,
      ...(typeof m.retry_attempt === "number" ? { retry_attempt: m.retry_attempt } : {}),
      ...(typeof m.retry_reason === "string" ? { retry_reason: m.retry_reason } : {}),
    },
  };
}

export function createSocketModeClient(options: SocketModeOptions): SocketModeClient {
  const clock = options.clock ?? systemClock;
  const random = options.random ?? Math.random;
  const open = options.webSocket ?? ((url: string) => new WebSocket(url) as WebSocketLike);
  const ackDeadlineMs = options.ackDeadlineMs ?? 3000;
  const helloTimeoutMs = options.helloTimeoutMs ?? 30_000;
  const baseMs = options.backoff?.baseMs ?? 1000;
  const maxMs = options.backoff?.maxMs ?? 30_000;
  const maxInFlight = options.maxInFlight ?? 64;
  const emit = (event: SocketModeEvent) => options.onEvent?.(event);

  let running = false;
  let failures = 0;
  let connecting = false;
  let retryTimer: unknown;
  const connections = new Set<Connection>();
  /** One decision per envelope id while it is being handled; a duplicate waits for it. */
  const handling = new Map<string, Promise<AckDecision>>();
  const work = new Set<Promise<void>>();

  function live() {
    return [...connections].filter((c) => !c.closed && !c.retiring);
  }

  function stopWith(reason: string) {
    if (!running) return;
    running = false;
    if (retryTimer !== undefined) clock.clearTimeout(retryTimer);
    retryTimer = undefined;
    for (const c of connections) close(c, 1000);
    emit({ kind: "stopped", reason });
  }

  function close(c: Connection, code: number) {
    if (c.helloTimer !== undefined) clock.clearTimeout(c.helloTimer);
    c.helloTimer = undefined;
    try {
      c.socket.close(code);
    } catch {
      // Already closing.
    }
  }

  function closeRetiredIfIdle() {
    if (!live().some((c) => c.hello)) return;
    for (const c of connections) if (c.retiring && !c.closed && c.inFlight === 0) close(c, 1000);
  }

  function scheduleRetry(reason: string, atLeastMs = 0) {
    if (!running || retryTimer !== undefined || connecting) return;
    const exponential = Math.min(maxMs, baseMs * 2 ** Math.min(failures, 20));
    const delayMs = Math.max(atLeastMs, Math.round(exponential * (0.5 + random() / 2)));
    failures++;
    emit({ kind: "retry_scheduled", delayMs, reason });
    retryTimer = clock.setTimeout(() => {
      retryTimer = undefined;
      void connect();
    }, delayMs);
  }

  async function connect() {
    if (!running || connecting) return;
    connecting = true;
    emit({ kind: "connecting", attempt: failures + 1 });
    let url: SlackApiResult<string>;
    try {
      url = await options.openConnection();
    } catch {
      url = { ok: false, error: "network" };
    }
    connecting = false;
    if (!running) return;
    if (!url.ok) {
      if (PERMANENT_AUTH_ERRORS.has(url.error))
        return stopWith(`apps.connections.open: ${url.error}`);
      return scheduleRetry(`apps.connections.open: ${url.error}`, url.retryAfterMs);
    }
    if (!socketUrlAllowed(url.value)) return scheduleRetry("apps.connections.open: bad url");
    let socket: WebSocketLike;
    try {
      socket = open(url.value);
    } catch {
      return scheduleRetry("websocket: could not open");
    }
    const c: Connection = { socket, hello: false, retiring: false, closed: false, inFlight: 0 };
    connections.add(c);
    c.helloTimer = clock.setTimeout(() => {
      c.helloTimer = undefined;
      if (!c.hello) close(c, 4000);
    }, helloTimeoutMs);
    socket.addEventListener("message", (event) => onMessage(c, event.data));
    socket.addEventListener("close", (event) => onClose(c, (event as CloseEvent).code ?? 1006));
    socket.addEventListener("error", () => {
      // A close event follows.
    });
  }

  function onClose(c: Connection, code: number) {
    if (c.closed) return;
    c.closed = true;
    if (c.helloTimer !== undefined) clock.clearTimeout(c.helloTimer);
    connections.delete(c);
    emit({ kind: "closed", code });
    if (!running) return;
    // A pending retry already owns the next attempt.
    if (!live().length && !connecting && retryTimer === undefined) {
      // A requested refresh reconnects at once (connect() is already under way); a drop backs off.
      if (c.retiring) void connect();
      else scheduleRetry(`socket closed (${code})`);
    }
  }

  function onMessage(c: Connection, data: unknown) {
    if (c.closed) return;
    const { envelope, control } = parseEnvelope(data);
    if (control) {
      if (control.type === "hello") {
        c.hello = true;
        failures = 0;
        if (c.helloTimer !== undefined) clock.clearTimeout(c.helloTimer);
        c.helloTimer = undefined;
        emit({
          kind: "connected",
          ...(typeof control.num_connections === "number"
            ? { numConnections: control.num_connections }
            : {}),
        });
        closeRetiredIfIdle();
      } else if (control.type === "disconnect") {
        const reason = typeof control.reason === "string" ? control.reason : "unknown";
        emit({ kind: "disconnect_requested", reason });
        if (reason === "link_disabled")
          return stopWith("Socket Mode was turned off (link_disabled)");
        c.retiring = true;
        if (retryTimer !== undefined) {
          clock.clearTimeout(retryTimer);
          retryTimer = undefined;
        }
        void connect();
      }
      return;
    }
    if (!envelope) return emit({ kind: "dropped", reason: "unparseable message" });
    receive(c, envelope);
  }

  function ack(c: Connection, envelope: Envelope, receivedAt: number, decision: AckDecision) {
    if (!decision.ack) {
      emit({ kind: "not_acked", envelopeId: envelope.envelope_id, reason: decision.reason });
      return;
    }
    if (c.closed || c.socket.readyState !== OPEN) {
      emit({ kind: "not_acked", envelopeId: envelope.envelope_id, reason: "socket closed" });
      return;
    }
    const message: Record<string, unknown> = { envelope_id: envelope.envelope_id };
    if (decision.payload && envelope.accepts_response_payload) message.payload = decision.payload;
    try {
      c.socket.send(JSON.stringify(message));
    } catch {
      emit({ kind: "not_acked", envelopeId: envelope.envelope_id, reason: "send failed" });
      return;
    }
    const elapsedMs = clock.now() - receivedAt;
    emit({
      kind: "acked",
      envelopeId: envelope.envelope_id,
      elapsedMs,
      late: elapsedMs > ackDeadlineMs,
    });
  }

  function receive(c: Connection, envelope: Envelope) {
    const receivedAt = clock.now();
    const id = envelope.envelope_id;
    let decision = handling.get(id);
    if (!decision) {
      if (handling.size >= maxInFlight) {
        emit({ kind: "not_acked", envelopeId: id, reason: "too many envelopes in flight" });
        return;
      }
      decision = (async (): Promise<AckDecision> => {
        try {
          return await options.handle(envelope, receivedAt);
        } catch {
          return { ack: false, reason: "handler failed" };
        }
      })();
      const started = decision;
      handling.set(id, started);
      void started.finally(() => {
        if (handling.get(id) === started) handling.delete(id);
      });
    }
    c.inFlight++;
    const done = decision
      .then((d) => ack(c, envelope, receivedAt, d))
      .finally(() => {
        c.inFlight--;
        work.delete(done);
        closeRetiredIfIdle();
      });
    work.add(done);
  }

  async function idle() {
    while (work.size) await Promise.allSettled([...work]);
  }

  return {
    start() {
      if (running) return;
      running = true;
      failures = 0;
      void connect();
    },
    async stop() {
      stopWith("stopped");
      await idle();
    },
    idle,
    get connected() {
      return live().some((c) => c.hello && c.socket.readyState === OPEN);
    },
  };
}

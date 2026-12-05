import { type EventEnvelope, validate } from "@agentrail/contracts";
import type { FactoryClient, StreamOptions } from "./index.ts";

/** Decode complete SSE records, including CRLF split across reads and multi-line data. */
export async function* envelopes(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  onEnd?: () => void,
): AsyncGenerator<EventEnvelope> {
  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  let pending = "",
    skipLF = false,
    id = "",
    event = "",
    data: string[] = [];
  const decoder = new TextDecoder();
  try {
    while (!signal?.aborted) {
      const chunk = await reader.read();
      if (chunk.done) break;
      pending += decoder.decode(chunk.value, { stream: true });
      while (pending.length && !signal?.aborted) {
        if (skipLF && pending.startsWith("\n")) pending = pending.slice(1);
        skipLF = false;
        const end = pending.search(/[\r\n]/);
        if (end < 0) break;
        const line = pending.slice(0, end);
        skipLF = pending[end] === "\r";
        pending = pending.slice(end + 1);
        if (!line) {
          if (event === "end") {
            onEnd?.();
            return;
          }
          if (data.length) {
            const parsed = validate("EventEnvelope", JSON.parse(data.join("\n")));
            if (!parsed.ok || (id && id !== parsed.value.id))
              throw new Error("Invalid event envelope or SSE id");
            yield parsed.value;
          }
          data = [];
          id = "";
          event = "";
        } else {
          const colon = line.indexOf(":");
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
          if (field === "data") data.push(value);
          if (field === "id" && !value.includes("\0")) id = value;
          if (field === "event") event = value;
        }
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

export type StreamStatus = "connecting" | "reconnecting" | "unauthorized" | "stopped";

export interface ReconnectOptions extends StreamOptions {
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onEvent?: (event: EventEnvelope) => void | Promise<void>;
  onStatus?: (status: StreamStatus) => void;
}

export async function untilAbort<T>(
  pending: Promise<T>,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (!signal) return pending;
  let abort: () => void = () => {};
  const stopped = new Promise<undefined>((resolve) => {
    abort = () => resolve(undefined);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([stopped, pending]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/** Resume on EOF or a transient failure. An explicit end event, abort or auth failure stops polling. */
export async function streamEventsWithReconnect(
  client: Pick<FactoryClient, "streamEvents">,
  options: ReconnectOptions = {},
): Promise<void> {
  const { signal, runId, onEvent, onStatus, sleep = sleepFor } = options;
  const max = Math.max(1, options.maxBackoffMs ?? 30_000);
  const initial = Math.min(max, Math.max(1, options.initialBackoffMs ?? 1_000));
  let delay = initial;
  let lastEventId = options.lastEventId;
  try {
    while (!signal?.aborted) {
      onStatus?.("connecting");
      let ended = false;
      const events = client.streamEvents({
        ...(runId === undefined ? {} : { runId }),
        ...(lastEventId === undefined ? {} : { lastEventId }),
        ...(signal ? { signal } : {}),
        onEnd: () => {
          ended = true;
        },
      });
      try {
        while (!signal?.aborted) {
          const next = await events.next().catch((error: unknown) => ({ error }));
          if (signal?.aborted) return;
          if ("error" in next) {
            const { error } = next;
            const status =
              typeof error === "object" && error !== null && "status" in error
                ? error.status
                : undefined;
            if (status === 401 || status === 403) {
              onStatus?.("unauthorized");
              return;
            }
            if (typeof status === "number" && status < 500) throw error;
            break;
          }
          if (next.done) break;
          await onEvent?.(next.value);
          lastEventId = next.value.id;
          delay = initial;
        }
      } finally {
        await events.return(undefined);
      }
      if (ended) {
        options.onEnd?.();
        return;
      }
      if (signal?.aborted) return;
      onStatus?.("reconnecting");
      if (signal?.aborted) return;
      await untilAbort(sleep(delay, signal), signal);
      delay = Math.min(max, delay * 2);
    }
  } finally {
    onStatus?.("stopped");
  }
}

/**
 * Server-sent events over the log, per API v0.
 *
 * Each stream is a cursor into the log. It reads pages after its cursor, sends them, and when it
 * has caught up waits for the source's append notification. Resuming from `Last-Event-ID` sets
 * the cursor, so events appended while the client was away (or while it reconnects) are read
 * from the log in order: no gaps, no duplicates, and nothing is buffered per client.
 *
 * Backpressure: the response body is a pull stream with a byte high-water mark. The stream only
 * reads more of the log when the transport has taken what it had. A client that stops reading
 * fills the queue; if it stays full for `stallMs` the stream is dropped (the client can resume
 * with Last-Event-ID). The queue never holds more than the high-water mark plus one page.
 */
import type { EventId, FactoryEvent } from "@agentrail/contracts";
import { approverRunEvent } from "@agentrail/contracts";
import type { ReadModelSource } from "./source.ts";

export interface SseOptions {
  /** Comment keepalive interval (API v0: 15 s). */
  keepaliveMs?: number;
  /** Drop a client whose queue stays full this long. */
  stallMs?: number;
  /** Byte high-water mark of a stream's queue. */
  highWaterMark?: number;
  /** Events read from the log per page. */
  pageSize?: number;
  /** Reconnect delay suggested to EventSource clients. */
  retryMs?: number;
}

export interface SseQuery {
  after?: EventId;
  runId?: string;
}

const encoder = new TextEncoder();

/** One SSE frame. Event JSON never contains a raw newline, so one `data:` line suffices. */
export function frame(id: string, json: string) {
  return `id: ${id}\ndata: ${json}\n\n`;
}

/** Tracks open streams so shutdown can end them all. */
export function sseHub(source: ReadModelSource, defaults: SseOptions = {}) {
  const open = new Set<() => void>();
  let closed = false;

  /**
   * A stream from `query`. The caller must have checked that `query.after` is known; if it
   * disappears the stream ends.
   */
  function stream(
    query: SseQuery,
    signal?: AbortSignal,
    access?: {
      mayRead(): Promise<boolean>;
      /** Current classification, downstream bindings and restricted grant. */
      visible?(event: FactoryEvent): Promise<boolean>;
      /** null closes the stream, undefined skips the event. */
      disclose(event: FactoryEvent): Promise<FactoryEvent | null | undefined>;
    },
  ): ReadableStream<Uint8Array> {
    const keepaliveMs = defaults.keepaliveMs ?? 15_000;
    const stallMs = defaults.stallMs ?? 30_000;
    const pageSize = defaults.pageSize ?? 256;
    let cursor = query.after;
    let wake: (() => void) | undefined;
    let dirty = false;
    let done = false;
    let fullSince: number | undefined;
    let keepalive: ReturnType<typeof setInterval> | undefined;
    let unsubscribe: (() => void) | undefined;
    let ctl: ReadableStreamDefaultController<Uint8Array> | undefined;
    let checking = false;

    function finish(error?: Error) {
      if (done) return;
      done = true;
      if (keepalive) clearInterval(keepalive);
      unsubscribe?.();
      open.delete(end);
      signal?.removeEventListener("abort", end);
      wake?.();
      if (ctl) {
        try {
          if (error) ctl.error(error);
          else ctl.close();
        } catch {
          // Already closed or errored.
        }
      }
    }
    const end = () => finish();

    return new ReadableStream<Uint8Array>(
      {
        start(controller) {
          ctl = controller;
          if (closed || signal?.aborted) {
            finish();
            return;
          }
          open.add(end);
          signal?.addEventListener("abort", end, { once: true });
          // Subscribe before the first read, so an append between read and wait is not missed.
          unsubscribe = source.subscribe(() => {
            dirty = true;
            wake?.();
          });
          controller.enqueue(encoder.encode(`retry: ${defaults.retryMs ?? 2000}\n\n`));
          keepalive = setInterval(
            () => {
              if (done) return;
              // An idle stream must still notice a session that expired or a viewer who lost
              // read: no event would arrive to be refused (ADR-0015).
              if (access && !checking) {
                checking = true;
                access.mayRead().then(
                  (ok) => {
                    checking = false;
                    if (!ok) finish();
                  },
                  () => finish(new Error("event stream unavailable")),
                );
              }
              const full = (controller.desiredSize ?? 1) <= 0;
              if (!full) {
                fullSince = undefined;
                controller.enqueue(encoder.encode(": keepalive\n\n"));
                return;
              }
              fullSince ??= Date.now();
              if (Date.now() - fullSince >= stallMs)
                finish(
                  new Error(
                    `SSE client stopped reading for ${stallMs} ms; dropped it (it can resume with Last-Event-ID)`,
                  ),
                );
            },
            Math.min(keepaliveMs, stallMs),
          );
          (keepalive as { unref?: () => void }).unref?.();
        },
        async pull(controller) {
          try {
            fullSince = undefined;
            while (!done) {
              dirty = false;
              const result = await source.events({
                ...(cursor === undefined ? {} : { after: cursor }),
                ...(query.runId === undefined ? {} : { runId: query.runId }),
                limit: pageSize,
              });
              if (done) return;
              if (!result.ok) {
                finish();
                return;
              }
              if (result.events.length > 0) {
                let emitted = false;
                for (const event of result.events) {
                  cursor = event.id;
                  const shown = access ? await access.disclose(event) : event;
                  if (done) return;
                  if (shown === null) {
                    finish();
                    return;
                  }
                  if (!shown) continue;
                  // Legacy team disclosure knows only the v1 catalog. A future handle
                  // requires an explicit visibility decision before it can be emitted.
                  const visible =
                    !access ||
                    (access.visible ? await access.visible(event) : event.typeVersion === 1);
                  if (visible) {
                    if (done) return;
                    emitted = true;
                    controller.enqueue(
                      encoder.encode(frame(event.id, JSON.stringify(approverRunEvent(shown)))),
                    );
                  }
                }
                if (emitted) return;
                continue;
              }
              // A directory change also wakes run-scoped streams with no new run events.
              if (access && !(await access.mayRead())) {
                finish();
                return;
              }
              if (done) return;
              if (!dirty) {
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
                wake = undefined;
              }
            }
          } catch {
            finish(new Error("event stream unavailable"));
          }
        },
        cancel() {
          finish();
        },
      },
      {
        highWaterMark: defaults.highWaterMark ?? 64 * 1024,
        size: (chunk) => chunk?.byteLength ?? 0,
      },
    );
  }

  return {
    stream,
    /** Number of open streams. */
    size: () => open.size,
    /** Ends every open stream cleanly and refuses new ones. */
    closeAll() {
      closed = true;
      for (const end of [...open]) end();
    },
  };
}

export type SseHub = ReturnType<typeof sseHub>;

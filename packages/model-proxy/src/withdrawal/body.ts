/** Deliver each body chunk under current authority. With zero read-ahead there is no queue of
 * authorized bytes left in this wrapper after the consumer stops pulling. */
export function guardedBody<T>(
  body: ReadableStream<T>,
  request: {
    signal: AbortSignal;
    use: (emit: () => void) => Promise<void>;
    close: () => void;
  },
): ReadableStream<T> {
  const reader = body.getReader();
  let abort: () => void;
  function finish() {
    request.signal.removeEventListener("abort", abort);
    request.close();
  }
  return new ReadableStream<T>(
    {
      start(controller) {
        abort = () => {
          controller.error(request.signal.reason);
          void reader.cancel(request.signal.reason).catch(() => {});
        };
        if (request.signal.aborted) abort();
        else request.signal.addEventListener("abort", abort, { once: true });
      },
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (request.signal.aborted) return;
          if (chunk.done) {
            controller.close();
            finish();
          } else {
            await request.use(() => controller.enqueue(chunk.value));
          }
        } catch (error) {
          controller.error(error);
          request.close();
        }
      },
      async cancel(reason) {
        const cancelled = reader.cancel(reason);
        finish();
        await cancelled;
      },
    },
    { highWaterMark: 0 },
  );
}

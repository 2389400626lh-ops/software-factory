/** Check the credential before releasing every chunk. A local tombstone also
 * closes idle connections immediately while the source is waiting for an event. */
export function sessionStream(
  response: Response,
  authorized: () => Promise<boolean>,
  onRevoke?: (close: () => void) => () => void,
) {
  const reader = response.body?.getReader();
  if (!reader) return response;
  let closed = false;
  let unsubscribe: (() => void) | undefined;
  function finish() {
    closed = true;
    unsubscribe?.();
  }
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        unsubscribe = onRevoke?.(() => {
          if (closed) return;
          finish();
          controller.close();
          void reader.cancel().catch(() => {});
        });
      },
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (closed) return;
          const allowed = !chunk.done && (await authorized());
          if (closed) return;
          if (chunk.done || !allowed) {
            finish();
            controller.close();
            await reader.cancel();
            return;
          }
          controller.enqueue(chunk.value);
        } catch {
          if (!closed) {
            finish();
            controller.error(new Error("Session stream closed"));
          }
          await reader.cancel().catch(() => {});
        }
      },
      cancel(reason) {
        finish();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, { status: response.status, headers: response.headers });
}

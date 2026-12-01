/** The loopback source does not own hosted cookies. Check the session again before
 * releasing each SSE chunk, including keepalives when the workspace is quiet. */
export function sessionStream(response: Response, authorized: () => Promise<boolean>) {
  const reader = response.body?.getReader();
  if (!reader) return response;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          controller.close();
          return;
        }
        if (!(await authorized())) {
          controller.close();
          await reader.cancel();
          return;
        }
        controller.enqueue(chunk.value);
      } catch {
        controller.error(new Error("Session stream closed"));
        await reader.cancel().catch(() => {});
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(stream, { status: response.status, headers: response.headers });
}

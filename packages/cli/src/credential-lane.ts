import type { Dispatcher } from "@agentrail/workflow";
export type EnterCredentialLane = Dispatcher["control"]["enterCredentialLane"];

/** Keep the lease admission through the final byte, including streaming model
 * responses. A control transition waits until the upstream body has been canceled. */
export async function credentialRequest(
  request: Request,
  enter: EnterCredentialLane,
  leaseId: string,
  lane: Parameters<EnterCredentialLane>[1],
  forward: (request: Request) => Promise<Response>,
) {
  const stop = new AbortController();
  const done = Promise.withResolvers<void>();
  let reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "cancel"> | undefined;
  let leave: (() => void) | undefined;
  const finish = () => {
    leave?.();
    done.resolve();
  };
  async function drain() {
    stop.abort();
    if (reader)
      try {
        await reader.cancel();
      } finally {
        finish();
      }
    await done.promise;
  }
  try {
    leave = await enter(leaseId, lane, drain);
    if (!leave || stop.signal.aborted) {
      finish();
      return new Response(null, { status: 403 });
    }
    const response = await forward(
      new Request(request.url, {
        method: request.method,
        headers: request.headers,
        signal: AbortSignal.any([request.signal, stop.signal]),
        ...(request.body && { body: request.body, duplex: "half" as const }),
      }),
    );
    if (!response.body) {
      finish();
      return response;
    }
    const stream = response.body.getReader();
    reader = stream;
    if (stop.signal.aborted) {
      await reader.cancel();
      finish();
      return new Response(null, { status: 403 });
    }

    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await stream.read();
            if (next.done || stop.signal.aborted) {
              finish();
              controller.close();
            } else controller.enqueue(next.value);
          } catch (e) {
            finish();
            controller.error(e);
          }
        },
        async cancel(reason) {
          try {
            await stream.cancel(reason);
          } finally {
            finish();
          }
        },
      }),
      { status: response.status, headers: response.headers },
    );
  } catch (e) {
    finish();
    throw e;
  }
}

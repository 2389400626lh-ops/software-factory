import type { NotificationTransport } from "./contract.ts";

async function requestPost(
  transport: NotificationTransport,
  endpoint: URL,
  headers: Record<string, string>,
  body: string | Uint8Array<ArrayBuffer>,
  signal?: AbortSignal,
): Promise<Response> {
  const timeout = AbortSignal.timeout(10_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  requestSignal.throwIfAborted();
  return transport(new URL(endpoint), {
    method: "POST",
    headers,
    body,
    signal: requestSignal,
    redirect: "manual",
  });
}

export async function post(
  transport: NotificationTransport,
  endpoint: URL,
  headers: Record<string, string>,
  body: string | Uint8Array<ArrayBuffer>,
  signal?: AbortSignal,
): Promise<number> {
  const response = await requestPost(transport, endpoint, headers, body, signal);
  void response.body?.cancel().catch(() => {});
  return response.status;
}

export const successful = (status: number) => status >= 200 && status < 300;
export const transient = (status: number) => status === 408 || status === 429 || status >= 500;

/** Ignore malformed or oversized provider JSON but preserve its HTTP status. */
export async function postWithBody(
  transport: NotificationTransport,
  endpoint: URL,
  headers: Record<string, string>,
  body: string,
  signal?: AbortSignal,
): Promise<{ status: number; json: unknown }> {
  const response = await requestPost(transport, endpoint, headers, body, signal);
  const reader = response.body?.getReader();
  let json: unknown;
  if (reader) {
    const buffer = new Uint8Array(4096);
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) {
          try {
            json = JSON.parse(new TextDecoder().decode(buffer.subarray(0, size)));
          } catch {
            /* Empty and non-JSON bodies are valid responses. */
          }
          break;
        }
        if (size + chunk.value.length > buffer.length) {
          void reader.cancel().catch(() => {});
          break;
        }
        buffer.set(chunk.value, size);
        size += chunk.value.length;
      }
    } finally {
      reader.releaseLock();
    }
  }
  return { status: response.status, json };
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

import type { NotificationTransport } from "./contract.ts";

export async function post(
  transport: NotificationTransport,
  endpoint: URL,
  headers: Record<string, string>,
  body: string | Uint8Array<ArrayBuffer>,
  signal?: AbortSignal,
): Promise<number> {
  const timeout = AbortSignal.timeout(10_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  requestSignal.throwIfAborted();
  const response = await transport(new URL(endpoint), {
    method: "POST",
    headers,
    body,
    signal: requestSignal,
    redirect: "manual",
  });
  void response.body?.cancel().catch(() => {});
  return response.status;
}

export const successful = (status: number) => status >= 200 && status < 300;
export const transient = (status: number) => status === 408 || status === 429 || status >= 500;

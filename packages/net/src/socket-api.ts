import { type RawResponse, send } from "./transport.ts";
import type { NetError, Result } from "./types.ts";

const decoder = new TextDecoder();

export function socketAPI(socketPath: string, timeoutMs: number) {
  async function call(method: string, path: string, body?: string): Promise<Result<RawResponse>> {
    const r = await send({
      socketPath,
      method,
      path,
      timeoutMs,
      ...(body === undefined ? {} : { body, headers: { "content-type": "application/json" } }),
    });
    if (!r.ok) return r;
    if (r.value.status < 200 || r.value.status >= 300)
      return { ok: false, error: apiError(r.value) };
    return r;
  }

  async function json<T>(
    method: string,
    path: string,
    check: (v: unknown) => v is T,
    body?: string,
  ): Promise<Result<T>> {
    const r = await call(method, path, body);
    if (!r.ok) return r;
    let v: unknown;
    try {
      v = JSON.parse(decoder.decode(r.value.body));
    } catch {
      return badResponse(path, "body is not JSON", r.value.status);
    }
    if (!check(v)) return badResponse(path, "unexpected shape", r.value.status);
    return { ok: true, value: v };
  }

  return { call, json };
}

export function apiError(res: RawResponse): NetError {
  try {
    const v = JSON.parse(decoder.decode(res.body)) as {
      error?: { code?: unknown; message?: unknown };
    };
    if (typeof v.error?.code === "string" && typeof v.error.message === "string") {
      return { code: v.error.code, message: v.error.message, status: res.status };
    }
  } catch {
    // fall through
  }
  return {
    code: "bad_response",
    message: `HTTP ${res.status} without an error body`,
    status: res.status,
  };
}

function badResponse<T>(path: string, why: string, status: number): Result<T> {
  return { ok: false, error: { code: "bad_response", message: `${path}: ${why}`, status } };
}

import { setTimeout as delay } from "node:timers/promises";

export interface GitHubError {
  status: number;
  message: string;
}
export type Result<T> = { ok: true; value: T } | { ok: false; error: GitHubError };
export const failure = (message: string, status = 0): { ok: false; error: GitHubError } => ({
  ok: false,
  error: { status, message },
});
export const success = <T>(value: T): Result<T> => ({ ok: true, value });

export interface TokenProvider {
  getToken(signal: AbortSignal): Promise<Result<string>>;
  readonly readOnly?: boolean;
}
export function staticToken(token: string): TokenProvider {
  return { readOnly: true, getToken: async () => success(token) };
}
export function redact(message: string, secrets: readonly string[] = []): string {
  for (const secret of secrets) if (secret) message = message.replaceAll(secret, "[redacted]");
  return message.replace(
    /Bearer\s+[^\s",]+|\b(?:gh[pousr]_|github_pat_|test-token-)[\w-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gi,
    "[redacted]",
  );
}

export interface TransportOptions {
  baseUrl?: string;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  maxRetries?: number;
  maxRetryDelayMs?: number;
}
export interface RequestOptions {
  method?: "GET" | "POST" | "PATCH";
  body?: unknown;
  accept?: string;
  signal?: AbortSignal;
}
const jsonMedia = "application/vnd.github+json";

function rateDelay(response: Response, message: string, attempt: number): number | undefined {
  const h = response.headers;
  if (
    response.status !== 429 &&
    !(
      response.status === 403 &&
      (h.has("retry-after") ||
        h.get("x-ratelimit-remaining") === "0" ||
        /rate limit/i.test(message))
    )
  )
    return;
  const after = h.get("retry-after");
  if (after !== null)
    return /^\d+$/.test(after) ? Number(after) * 1000 : Math.max(0, Date.parse(after) - Date.now());
  if (h.get("x-ratelimit-remaining") === "0" && h.has("x-ratelimit-reset"))
    return Math.max(0, Number(h.get("x-ratelimit-reset")) * 1000 - Date.now());
  return 60_000 * 2 ** attempt;
}
export function createGitHubClient(options: TransportOptions & { tokenProvider: TokenProvider }) {
  const base = new URL(`${(options.baseUrl ?? "https://api.github.com").replace(/\/+$/, "")}/`);
  async function send(
    path: string,
    opts: RequestOptions,
  ): Promise<Result<{ data: unknown; link: string | null; url: URL }>> {
    const method = opts.method ?? "GET";
    if (method !== "GET" && options.tokenProvider.readOnly)
      return failure("Read-only token provider");
    try {
      const url = new URL(path, base);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.origin !== base.origin ||
        !url.pathname.startsWith(base.pathname) ||
        url.username ||
        url.password
      )
        return failure("Invalid API URL");
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 90_000);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        const auth = await options.tokenProvider.getToken(signal);
        if (!auth.ok) return auth;
        const response = await (options.fetch ?? fetch)(url, {
          method,
          signal,
          redirect: "error",
          headers: {
            Authorization: `Bearer ${auth.value}`,
            "User-Agent": "agentrail-software-factory",
            Accept: opts.accept ?? jsonMedia,
            ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        });
        const body = await response.text();
        if (response.ok) {
          const data: unknown =
            opts.accept === "application/vnd.github.diff" ? body : body ? JSON.parse(body) : null;
          return success({ data, link: response.headers.get("link"), url });
        }
        let message = `GitHub HTTP ${response.status}`;
        try {
          const parsed: unknown = JSON.parse(body);
          if (isRecord(parsed) && typeof parsed.message === "string")
            message = redact(parsed.message, [auth.value]).slice(0, 500);
        } catch {}
        const ms = rateDelay(response, message, attempt);
        if (
          ms === undefined ||
          !(ms <= (options.maxRetryDelayMs ?? 60_000)) ||
          attempt >= (options.maxRetries ?? 2)
        )
          return failure(message, response.status);
        await delay(ms, undefined, { signal });
      }
    } catch {
      return failure("GitHub request failed, timed out, or returned invalid data");
    }
  }
  async function request<T>(
    path: string,
    decode: (data: unknown) => T,
    opts: RequestOptions = {},
  ): Promise<Result<T>> {
    const result = await send(path, opts);
    if (!result.ok) return result;
    try {
      return success(decode(result.value.data));
    } catch {
      return failure("Malformed GitHub response");
    }
  }
  async function pages<T>(
    path: string,
    decode: (data: unknown) => T[],
    opts: RequestOptions = {},
  ): Promise<Result<T[]>> {
    const items: T[] = [];
    const seen = new Set<string>();
    let next = path;
    for (;;) {
      const page = await send(next, opts);
      if (!page.ok) return page;
      const { data, url, link } = page.value;
      try {
        for (const item of decode(data)) items.push(item);
        seen.add(url.href);
        const target = link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
        if (!target) return success(items);
        const resolved = new URL(target, url);
        if (resolved.origin !== url.origin || seen.has(resolved.href))
          return failure("Invalid pagination link");
        next = resolved.href;
      } catch {
        return failure("Malformed GitHub page");
      }
    }
  }
  return { request, pages };
}
export type GitHubClient = ReturnType<typeof createGitHubClient>;
export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export function object(value: unknown) {
  if (!isRecord(value)) throw Error();
  return value;
}
export function string(value: unknown) {
  if (typeof value !== "string") throw Error();
  return value;
}
export function count(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw Error();
  return value;
}
export function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw Error();
  return value;
}
export function repoPath(slug: string) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug) || slug.split("/").some((s) => s === "." || s === ".."))
    throw Error("Invalid repository slug");
  return `repos/${slug}`;
}

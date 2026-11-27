/**
 * The few Slack Web API methods the app calls, over an injected `fetch`. Tokens are passed per
 * client and never appear in errors: a failure names the method and Slack's error code only.
 *
 * Methods (https://docs.slack.dev/reference/methods/): `apps.connections.open` with the
 * app-level token (`xapp-…`) as a Bearer header; `chat.postMessage`, `chat.postEphemeral` and
 * `chat.update` with the bot token.
 */

export type SlackApiResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      /** Slack's error code (`invalid_auth`, `ratelimited`), or `http_<status>`, or `network`. */
      error: string;
      /** From `Retry-After`, when Slack rate-limited the call. */
      retryAfterMs?: number;
    };

export type MessageRef = { channel: string; ts: string };

export interface SlackWebApi {
  /** A fresh Socket Mode WebSocket URL. */
  openConnection(): Promise<SlackApiResult<string>>;
  postMessage(message: {
    channel: string;
    text: string;
    blocks?: unknown[];
  }): Promise<SlackApiResult<MessageRef>>;
  postEphemeral(message: {
    channel: string;
    user: string;
    text: string;
  }): Promise<SlackApiResult<void>>;
  update(message: MessageRef & { text: string; blocks?: unknown[] }): Promise<SlackApiResult<void>>;
}

export type SlackWebApiOptions = {
  /** The app-level token, for `apps.connections.open` only. */
  appToken: string;
  /** The bot token, for messages. */
  botToken: string;
  /** Default `https://slack.com/api/`. Tests point it at a fake on 127.0.0.1. */
  baseUrl?: string;
  fetch?: (url: URL, request: RequestInit) => Promise<Response>;
  /** Per-call timeout. Default 10 s. */
  timeoutMs?: number;
};

/** Error codes for which retrying with the same token can't help. */
export const PERMANENT_AUTH_ERRORS: ReadonlySet<string> = new Set([
  "invalid_auth",
  "not_authed",
  "not_allowed_token_type",
  "token_revoked",
  "token_expired",
  "account_inactive",
  "missing_args",
]);

export function slackWebApi(options: SlackWebApiOptions): SlackWebApi {
  const base = new URL(options.baseUrl ?? "https://slack.com/api/");
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const call = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function post(
    method: string,
    token: string,
    body: Record<string, unknown> | undefined,
  ): Promise<SlackApiResult<Record<string, unknown>>> {
    let response: Response;
    try {
      response = await call(new URL(method, base), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": body
            ? "application/json; charset=utf-8"
            : "application/x-www-form-urlencoded",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { ok: false, error: "network" };
    }
    const retryAfter = Number(response.headers.get("retry-after"));
    const retryAfterMs =
      Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 3600) * 1000 : undefined;
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      json = undefined;
    }
    const data =
      json && typeof json === "object" && !Array.isArray(json)
        ? (json as Record<string, unknown>)
        : undefined;
    if (response.status === 429)
      return { ok: false, error: "ratelimited", ...(retryAfterMs ? { retryAfterMs } : {}) };
    if (!response.ok || !data)
      return {
        ok: false,
        error: `http_${response.status}`,
        ...(retryAfterMs ? { retryAfterMs } : {}),
      };
    if (data.ok !== true)
      return {
        ok: false,
        error:
          typeof data.error === "string" && /^[a-z_]{1,64}$/.test(data.error)
            ? data.error
            : "unknown",
      };
    return { ok: true, value: data };
  }

  return {
    async openConnection() {
      const result = await post("apps.connections.open", options.appToken, undefined);
      if (!result.ok) return result;
      const url = result.value.url;
      return typeof url === "string" ? { ok: true, value: url } : { ok: false, error: "no_url" };
    },
    async postMessage(message) {
      const result = await post("chat.postMessage", options.botToken, message);
      if (!result.ok) return result;
      const { channel, ts } = result.value;
      return typeof channel === "string" && typeof ts === "string"
        ? { ok: true, value: { channel, ts } }
        : { ok: false, error: "no_ts" };
    },
    async postEphemeral(message) {
      const result = await post("chat.postEphemeral", options.botToken, message);
      return result.ok ? { ok: true, value: undefined } : result;
    },
    async update(message) {
      const result = await post("chat.update", options.botToken, message);
      return result.ok ? { ok: true, value: undefined } : result;
    },
  };
}

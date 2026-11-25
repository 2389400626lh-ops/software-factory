import type { AppCredentials } from "./credentials.ts";
import {
  describeFetchError,
  type FetchLike,
  GITHUB_HEADERS,
  refusal,
  withTimeout,
} from "./http.ts";
import { signAppJwt } from "./jwt.ts";
import { appError, fail, type GitHubAppError, ok, type Result } from "./result.ts";

export interface Installation {
  readonly id: number;
  readonly appId: number;
  /** The account the app was installed on. */
  readonly account: string;
  /** `User` or `Organization`. */
  readonly targetType: string;
  /** `all` or `selected`. */
  readonly repositorySelection: string;
}

export interface InstallationQueryOptions {
  readonly app: Pick<AppCredentials, "apiBaseUrl" | "clientId" | "privateKey">;
  readonly fetch?: FetchLike;
  readonly signal?: AbortSignal;
  /** Epoch milliseconds; injectable for tests. */
  readonly now?: () => number;
  /** Per request. Default 30 s. */
  readonly requestTimeoutMs?: number;
}

const MAX_PAGES = 20;

/**
 * Lists the app's installations (`GET /app/installations`) with an App JWT,
 * following `Link: rel="next"` only within the API origin, so the JWT never
 * goes anywhere else.
 */
export async function listInstallations(
  options: InstallationQueryOptions,
): Promise<Result<Installation[], GitHubAppError>> {
  const now = options.now ?? Date.now;
  const doFetch = options.fetch ?? fetch;
  const origin = new URL(options.app.apiBaseUrl).origin;
  const found: Installation[] = [];
  let next: string | null = `${options.app.apiBaseUrl}/app/installations?per_page=100`;
  for (let page = 0; next !== null && page < MAX_PAGES; page++) {
    const jwt = await signAppJwt({
      issuer: options.app.clientId,
      privateKey: options.app.privateKey,
      now: now(),
    });
    if (!jwt.ok) return jwt;
    let response: Response;
    try {
      response = await doFetch(next, {
        method: "GET",
        headers: { ...GITHUB_HEADERS, authorization: `Bearer ${jwt.value.expose()}` },
        redirect: "error",
        signal: withTimeout(options.signal, options.requestTimeoutMs ?? 30_000),
      });
    } catch (error) {
      if (options.signal?.aborted)
        return fail(appError("aborted", "the installation lookup was cancelled"));
      return fail(
        appError(
          "network_error",
          `could not reach ${new URL(origin).host} (${describeFetchError(error)})`,
        ),
      );
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      // Only the status: the request carries the App's JWT, which an error page could quote.
      return fail(
        appError(
          "github_error",
          refusal("to list the app's installations", response.status, {
            401: "GitHub did not accept the app's JWT: check the stored private key and this machine's clock.",
            404: "The app may have been deleted.",
          }),
          response.status,
        ),
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return fail(appError("invalid_response", "the installation list is not JSON"));
    }
    if (!Array.isArray(body))
      return fail(appError("invalid_response", "the installation list is not an array"));
    for (const item of body) {
      const installation = parseInstallation(item);
      if (installation !== null) found.push(installation);
    }
    next = nextLink(response.headers.get("link"), origin);
  }
  return ok(found);
}

export interface WaitForInstallationOptions extends InstallationQueryOptions {
  /** Only accept an installation on this account (case-insensitive). */
  readonly account?: string;
  /** Default 3 s. */
  readonly intervalMs?: number;
  /** Default 15 minutes. */
  readonly timeoutMs?: number;
  /** Injectable for tests. Must reject or resolve early when `signal` aborts. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Polls until the owner installs the app, then returns that installation.
 * Network errors, 5xx and 429 are retried until the deadline; any other error
 * (a 401 means the key or issuer is wrong) ends the wait at once.
 */
export async function waitForInstallation(
  options: WaitForInstallationOptions,
): Promise<Result<Installation, GitHubAppError>> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + (options.timeoutMs ?? 15 * 60_000);
  const wanted = options.account?.toLowerCase();
  for (;;) {
    if (options.signal?.aborted)
      return fail(appError("aborted", "the installation wait was cancelled"));
    const listed = await listInstallations(options);
    if (listed.ok) {
      const match = listed.value.find(
        (i) => wanted === undefined || i.account.toLowerCase() === wanted,
      );
      if (match !== undefined) return ok(match);
    } else if (!isTransient(listed.error)) {
      return listed;
    }
    if (now() >= deadline) {
      return fail(appError("timeout", "the app was not installed in time"));
    }
    await sleep(
      Math.min(options.intervalMs ?? 3000, Math.max(0, deadline - now())),
      options.signal,
    );
  }
}

function isTransient(error: GitHubAppError): boolean {
  if (error.code === "network_error") return true;
  return (
    error.code === "github_error" &&
    error.status !== undefined &&
    (error.status >= 500 || error.status === 429)
  );
}

function parseInstallation(item: unknown): Installation | null {
  if (typeof item !== "object" || item === null) return null;
  const i = item as Record<string, unknown>;
  const account = i.account as Record<string, unknown> | null | undefined;
  if (typeof i.id !== "number" || typeof account !== "object" || account === null) return null;
  const login =
    typeof account.login === "string"
      ? account.login
      : typeof account.slug === "string"
        ? account.slug
        : null;
  if (login === null) return null;
  return {
    id: i.id,
    appId: typeof i.app_id === "number" ? i.app_id : 0,
    account: login,
    targetType: typeof i.target_type === "string" ? i.target_type : "",
    repositorySelection: typeof i.repository_selection === "string" ? i.repository_selection : "",
  };
}

/** The `rel="next"` URL of a Link header, if it stays on `origin`. */
export function nextLink(header: string | null, origin: string): string | null {
  if (header === null) return null;
  for (const part of header.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
    if (match?.[1] === undefined) continue;
    try {
      const url = new URL(match[1]);
      return url.origin === origin ? url.toString() : null;
    } catch {
      return null;
    }
  }
  return null;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

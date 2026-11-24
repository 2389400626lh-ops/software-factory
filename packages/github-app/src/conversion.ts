import type { AppCredentials } from "./credentials.ts";
import { type GitHubHost, hostKey } from "./hosts.ts";
import {
  describeFetchError,
  type FetchLike,
  GITHUB_HEADERS,
  githubMessage,
  withTimeout,
} from "./http.ts";
import { appError, fail, type GitHubAppError, ok, type Result } from "./result.ts";
import { type Secret, secret } from "./secret.ts";

export interface ExchangeOptions {
  readonly host: GitHubHost;
  readonly fetch?: FetchLike;
  readonly signal?: AbortSignal;
  /** Default 30 s. */
  readonly timeoutMs?: number;
}

const CODE = /^[A-Za-z0-9_-]{1,256}$/;

/**
 * Exchanges a manifest code at `POST /app-manifests/{code}/conversions`. The
 * call needs no authentication: the one-hour, single-use code is the
 * credential, which is why it travels as a `Secret`.
 */
export async function exchangeManifestCode(
  code: Secret,
  options: ExchangeOptions,
): Promise<Result<AppCredentials, GitHubAppError>> {
  const raw = code.expose();
  if (!CODE.test(raw)) {
    return fail(appError("missing_code", "the callback's code is not in the format GitHub uses"));
  }
  const doFetch = options.fetch ?? fetch;
  const signal = withTimeout(options.signal, options.timeoutMs ?? 30_000);
  let response: Response;
  try {
    response = await doFetch(`${options.host.apiBaseUrl}/app-manifests/${raw}/conversions`, {
      method: "POST",
      headers: GITHUB_HEADERS,
      redirect: "error",
      signal,
    });
  } catch (error) {
    if (options.signal?.aborted)
      return fail(appError("aborted", "the code exchange was cancelled"));
    if (signal.aborted)
      return fail(appError("timeout", "GitHub did not answer the code exchange in time"));
    return fail(
      appError(
        "network_error",
        `could not reach ${new URL(options.host.apiBaseUrl).host} for the code exchange (${describeFetchError(error)})`,
      ),
    );
  }

  if (response.status !== 201 && response.status !== 200) {
    const message = await githubMessage(response);
    const hint =
      response.status === 404
        ? " The code may have expired (codes last one hour) or been used already."
        : response.status === 422
          ? " GitHub rejected the code or rate-limited the exchange."
          : "";
    return fail(
      appError(
        "github_error",
        `GitHub refused the code exchange (HTTP ${response.status}: ${message}).${hint}`,
        response.status,
      ),
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return fail(appError("invalid_response", "GitHub's answer to the code exchange is not JSON"));
  }
  // Never quote the body in an error: a 2xx body holds the private key.
  return parseConversion(body, options.host);
}

function parseConversion(body: unknown, host: GitHubHost): Result<AppCredentials, GitHubAppError> {
  const missing = (field: string) =>
    fail(
      appError("invalid_response", `GitHub's answer to the code exchange lacks a valid "${field}"`),
    );
  if (typeof body !== "object" || body === null) return missing("body");
  const b = body as Record<string, unknown>;
  if (typeof b.id !== "number" || !Number.isSafeInteger(b.id)) return missing("id");
  if (typeof b.slug !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(b.slug)) return missing("slug");
  if (typeof b.client_id !== "string" || b.client_id === "") return missing("client_id");
  if (typeof b.client_secret !== "string" || b.client_secret === "")
    return missing("client_secret");
  if (typeof b.pem !== "string" || !b.pem.includes("PRIVATE KEY")) return missing("pem");
  if (
    b.webhook_secret !== null &&
    b.webhook_secret !== undefined &&
    typeof b.webhook_secret !== "string"
  ) {
    return missing("webhook_secret");
  }
  const owner = b.owner as Record<string, unknown> | null | undefined;
  if (typeof owner !== "object" || owner === null || typeof owner.login !== "string") {
    return missing("owner");
  }
  const htmlUrl =
    typeof b.html_url === "string" && /^https?:\/\//.test(b.html_url)
      ? b.html_url
      : `${host.webBaseUrl}/apps/${b.slug}`;
  const permissions: Record<string, string> = {};
  if (typeof b.permissions === "object" && b.permissions !== null) {
    for (const [key, value] of Object.entries(b.permissions)) {
      if (typeof value === "string") permissions[key] = value;
    }
  }
  const events = Array.isArray(b.events) ? b.events.filter((e) => typeof e === "string") : [];
  return ok({
    host: hostKey(host.webBaseUrl),
    webBaseUrl: host.webBaseUrl,
    apiBaseUrl: host.apiBaseUrl,
    id: b.id,
    slug: b.slug,
    name: typeof b.name === "string" ? b.name : b.slug,
    clientId: b.client_id,
    owner: { login: owner.login, type: typeof owner.type === "string" ? owner.type : "User" },
    htmlUrl,
    permissions,
    events,
    createdAt: typeof b.created_at === "string" ? b.created_at : new Date().toISOString(),
    installationId: null,
    privateKey: secret(b.pem),
    webhookSecret:
      typeof b.webhook_secret === "string" && b.webhook_secret !== ""
        ? secret(b.webhook_secret)
        : null,
    clientSecret: secret(b.client_secret),
  });
}

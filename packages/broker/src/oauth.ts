/** RFC 6749 §5.2 error codes, plus `invalid_target` from RFC 8693 §2.2.2 / RFC 8707. */
export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unauthorized_client"
  | "unsupported_grant_type"
  | "invalid_scope"
  | "invalid_target"
  | "server_error"
  | "temporarily_unavailable";

/**
 * A refusal. `error` and `description` go to the caller and stay deliberately
 * vague. `reason` is the precise cause: it goes to the audit log only, so a
 * caller probing the token endpoint learns nothing about why it was refused.
 */
export interface OAuthError {
  readonly status: number;
  readonly error: OAuthErrorCode;
  readonly description: string;
  readonly reason: string;
}

const DESCRIPTIONS: Record<OAuthErrorCode, string> = {
  invalid_request: "The request is malformed.",
  invalid_client: "Client authentication failed.",
  invalid_grant: "The subject token is not acceptable.",
  unauthorized_client: "The client may not use this grant.",
  unsupported_grant_type: "Only RFC 8693 token exchange is supported.",
  invalid_scope: "The requested scope is not permitted.",
  invalid_target: "The requested resource is not permitted.",
  server_error: "The broker failed to complete the request.",
  temporarily_unavailable: "The upstream authorization server is unavailable.",
};

const STATUS: Record<OAuthErrorCode, number> = {
  invalid_request: 400,
  invalid_client: 401,
  invalid_grant: 400,
  unauthorized_client: 400,
  unsupported_grant_type: 400,
  invalid_scope: 400,
  invalid_target: 400,
  server_error: 500,
  temporarily_unavailable: 503,
};

export function oauthError(error: OAuthErrorCode, reason: string): OAuthError {
  return { status: STATUS[error], error, description: DESCRIPTIONS[error], reason };
}

export const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
export const JWT_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:jwt";
export const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

/**
 * Reads a form parameter that must appear at most once (RFC 6749 §3.2:
 * "parameters MUST NOT be included more than once"). A repeated parameter is a
 * classic way to make two parsers disagree, so it is always refused.
 */
export function single(
  form: URLSearchParams,
  name: string,
): { ok: true; value: string | undefined } | { ok: false } {
  const values = form.getAll(name);
  if (values.length > 1) return { ok: false };
  return { ok: true, value: values[0] };
}

/** Splits an RFC 6749 §3.3 scope string. Returns undefined when a token is malformed. */
export function parseScope(scope: string): string[] | undefined {
  if (scope === "") return [];
  const tokens = scope.split(" ");
  // scope-token = 1*( %x21 / %x23-5B / %x5D-7E )
  if (tokens.some((token) => !/^[\x21\x23-\x5B\x5D-\x7E]+$/.test(token))) return undefined;
  return [...new Set(tokens)];
}

export function jsonResponse(
  status: number,
  body: unknown,
  headers?: Readonly<Record<string, string>>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      // RFC 6749 §5.1: token responses must never be cached.
      "cache-control": "no-store",
      pragma: "no-cache",
      ...headers,
    },
  });
}

export function oauthErrorResponse(error: OAuthError): Response {
  const headers: Record<string, string> = {};
  if (error.error === "invalid_client") headers["www-authenticate"] = "Bearer";
  return jsonResponse(
    error.status,
    { error: error.error, error_description: error.description },
    headers,
  );
}

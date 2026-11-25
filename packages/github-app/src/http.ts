/** The subset of `fetch` this package calls; inject a fake in tests. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export const GITHUB_HEADERS: Readonly<Record<string, string>> = {
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  "user-agent": "agentrail-factory",
};

/** A signal that fires on the caller's abort or after `timeoutMs`. */
export function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

/**
 * A short, safe description of a failed fetch. Runtime error messages can quote
 * the request URL, which for the code exchange contains the code, so only the
 * error name and a system error code (ECONNREFUSED…) are kept.
 */
export function describeFetchError(error: unknown): string {
  const name = error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "Error";
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
  const code =
    (cause as { code?: unknown } | undefined)?.code ??
    (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && /^[A-Z_]{2,40}$/.test(code) ? `${name}, ${code}` : name;
}

/**
 * A diagnostic for a refused credential-bearing request: the status and locally written
 * guidance only. The forge's own `message` and reason phrase are left out, because a gateway
 * or error handler can quote the request back, and these requests carry a manifest code or an
 * App JWT.
 */
export function refusal(what: string, status: number, hints: Record<number, string> = {}): string {
  const hint = hints[status] ?? (status >= 500 ? "GitHub had a server error; try again." : "");
  return `GitHub refused ${what} (HTTP ${status}).${hint === "" ? "" : ` ${hint}`}`;
}

const SECRET_SHAPES: readonly RegExp[] = [
  // PEM blocks, complete or cut short.
  /-----BEGIN [A-Z0-9 ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*-----|$)/g,
  // JSON Web Tokens (an App JWT).
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,
  // GitHub tokens: classic and fine-grained, user-to-server, server-to-server, refresh.
  /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})/g,
  // Old-style installation tokens and client secrets: 40 hex digits.
  /\b(?:v1\.)?[0-9a-f]{40}\b/g,
];

/** `text` with anything shaped like a GitHub credential replaced by `[redacted]`. */
export function scrubSecrets(text: string): string {
  let out = text;
  for (const shape of SECRET_SHAPES) out = out.replace(shape, "[redacted]");
  return out;
}

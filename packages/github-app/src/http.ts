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
  const name = error instanceof Error ? error.name : "Error";
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
  const code =
    (cause as { code?: unknown } | undefined)?.code ??
    (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && /^[A-Z_]{2,40}$/.test(code) ? `${name}, ${code}` : name;
}

/** GitHub's `message` field from an error body, trimmed and stripped of control characters. */
export async function githubMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: unknown };
    if (typeof body.message === "string") {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters
      return body.message.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);
    }
  } catch {
    // Not JSON; fall through.
  }
  return response.statusText.slice(0, 100);
}

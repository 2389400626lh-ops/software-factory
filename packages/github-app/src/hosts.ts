import { appError, fail, type GitHubAppError, ok, type Result } from "./result.ts";

/**
 * Where GitHub lives. github.com splits the web pages and the REST API across
 * two hosts; GitHub Enterprise Server serves the API under `/api/v3` on the
 * same host. Tests point both at a fake on 127.0.0.1.
 */
export interface GitHubHost {
  /** The web origin, where the manifest form posts and apps are installed. */
  readonly webBaseUrl: string;
  /** The REST API base, without a trailing slash. */
  readonly apiBaseUrl: string;
}

export const GITHUB_COM: GitHubHost = {
  webBaseUrl: "https://github.com",
  apiBaseUrl: "https://api.github.com",
};

/** The URLs of a GitHub Enterprise Server instance, from its hostname. */
export function enterpriseServer(hostname: string): GitHubHost {
  return { webBaseUrl: `https://${hostname}`, apiBaseUrl: `https://${hostname}/api/v3` };
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Checks a host and strips trailing slashes. HTTPS only, except loopback
 * (tests). The code exchange and the App JWT must never travel in clear text.
 */
export function checkHost(host: GitHubHost): Result<GitHubHost, GitHubAppError> {
  const web = checkBaseUrl(host.webBaseUrl, "webBaseUrl");
  if (!web.ok) return web;
  const api = checkBaseUrl(host.apiBaseUrl, "apiBaseUrl");
  if (!api.ok) return api;
  return ok({ webBaseUrl: web.value, apiBaseUrl: api.value });
}

function checkBaseUrl(value: string, label: string): Result<string, GitHubAppError> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail(appError("invalid_options", `${label} is not a URL`));
  }
  const secure =
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  if (!secure) {
    return fail(appError("invalid_options", `${label} must use https (http only on loopback)`));
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return fail(
      appError("invalid_options", `${label} must not carry credentials, a query or a fragment`),
    );
  }
  return ok(`${url.origin}${url.pathname}`.replace(/\/+$/, ""));
}

/** `github.com`, or `ghe.example.com:8443`: the key the credential store files apps under. */
export function hostKey(webBaseUrl: string): string {
  return new URL(webBaseUrl).host.toLowerCase();
}

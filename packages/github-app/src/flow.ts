import { exchangeManifestCode } from "./conversion.ts";
import { type AppCredentials, installationUrl } from "./credentials.ts";
import { checkHost, GITHUB_COM, type GitHubHost } from "./hosts.ts";
import type { FetchLike } from "./http.ts";
import { type LoopbackReply, type LoopbackServer, listenLoopback } from "./loopback.ts";
import {
  type AppOwner,
  buildManifest,
  checkOwner,
  type ManifestOptions,
  manifestFormUrl,
} from "./manifest.ts";
import { errorPage, plainPage, startPage, successPage } from "./pages.ts";
import { constantTimeEqual, randomToken } from "./random.ts";
import { appError, fail, type GitHubAppError, ok, type Result } from "./result.ts";
import { secret } from "./secret.ts";

export interface CreateAppOptions {
  /** A personal account or an organization. */
  readonly owner: AppOwner;
  /** github.com by default; `enterpriseServer(host)` for GHES; a fake in tests. */
  readonly host?: GitHubHost;
  /** Name, homepage, permission preset, webhook. The flow fills in `redirectUrl`. */
  readonly manifest?: Omit<ManifestOptions, "redirectUrl">;
  /**
   * Opens the start page in a browser. The CLI passes one; the default prints
   * the URL for the person to open.
   */
  readonly openBrowser?: (url: string) => void | Promise<void>;
  /** Where progress lines go. Default: `console.error`. Never receives a secret. */
  readonly print?: (line: string) => void;
  /** How long to wait for GitHub's redirect. Default 15 minutes. */
  readonly timeoutMs?: number;
  /** Timeout for the code exchange request. Default 30 s. */
  readonly exchangeTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetch?: FetchLike;
}

export interface CreatedApp {
  readonly credentials: AppCredentials;
  /** Where the owner installs the app on their repositories. */
  readonly installUrl: string;
}

export const DEFAULT_FLOW_TIMEOUT_MS = 15 * 60_000;

/**
 * Registers the factory's GitHub App through GitHub's manifest flow:
 *
 * 1. Listens on 127.0.0.1 (random port) and opens a start page that posts
 *    the manifest to GitHub with a random `state`.
 * 2. The owner confirms on GitHub; GitHub redirects the browser to
 *    `/callback?code=…&state=…`.
 * 3. A missing or mismatched `state` stops the flow (fail closed). Otherwise
 *    the code is exchanged for the app's id, slug and credentials.
 *
 * The server is closed on every path: success, error, timeout and abort.
 * The code is single-use, so the first valid callback is the only one served.
 */
export async function createAppFromManifest(
  options: CreateAppOptions,
): Promise<Result<CreatedApp, GitHubAppError>> {
  const print = options.print ?? ((line: string) => console.error(line));
  const host = checkHost(options.host ?? GITHUB_COM);
  if (!host.ok) return host;
  const owner = checkOwner(options.owner);
  if (!owner.ok) return owner;
  // Build once with a placeholder to validate the options before opening a port.
  const draft = buildManifest({ ...options.manifest, redirectUrl: "http://127.0.0.1/callback" });
  if (!draft.ok) return draft;
  if (options.signal?.aborted) return fail(appError("aborted", "the setup was cancelled"));

  const state = randomToken(32);
  const startPath = `/start/${randomToken(16)}`;
  const formAction = manifestFormUrl(owner.value, state, host.value);
  const exchangeAbort = new AbortController();

  let phase: "waiting" | "exchanging" | "done" = "waiting";
  let settle!: (result: Result<CreatedApp, GitHubAppError>) => void;
  const outcome = new Promise<Result<CreatedApp, GitHubAppError>>((resolve) => {
    settle = resolve;
  });
  const finish = (result: Result<CreatedApp, GitHubAppError>) => {
    if (phase === "done") return;
    phase = "done";
    settle(result);
  };
  const stop = (error: GitHubAppError, status: number, page: string): LoopbackReply => ({
    response: errorPage(status, page),
    afterSend: () => finish(fail(error)),
  });

  let server: LoopbackServer | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    exchangeAbort.abort();
    finish(fail(appError("aborted", "the setup was cancelled")));
  };

  const handle = async (request: Request): Promise<LoopbackReply> => {
    const port = server?.port;
    const hostHeader = request.headers.get("host");
    // Refuse anything not addressed to this loopback port (DNS rebinding).
    if (hostHeader !== `127.0.0.1:${port}` && hostHeader !== `localhost:${port}`) {
      return { response: plainPage(421, "wrong host") };
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return { response: plainPage(405, "method not allowed") };
    }
    const url = new URL(request.url);
    if (url.pathname === startPath) {
      if (phase !== "waiting")
        return { response: errorPage(410, "This setup link was already used.") };
      const manifest = { ...draft.value, redirect_url: `${server?.origin}/callback` };
      return { response: startPage(formAction, manifest, randomToken(16)) };
    }
    if (url.pathname !== "/callback") return { response: plainPage(404, "not found") };
    if (phase !== "waiting") {
      return { response: errorPage(409, "This setup already received GitHub's answer.") };
    }

    const gotState = url.searchParams.get("state");
    if (gotState === null || gotState === "") {
      return stop(
        appError("missing_state", "GitHub's redirect arrived without a state; refusing it"),
        400,
        "The request had no state, so it can't be matched to this setup.",
      );
    }
    if (!constantTimeEqual(gotState, state)) {
      return stop(
        appError("state_mismatch", "the redirect's state does not match this setup; refusing it"),
        400,
        "The request's state does not match this setup.",
      );
    }
    const code = url.searchParams.get("code");
    if (code === null || code === "") {
      return stop(
        appError("missing_code", "GitHub's redirect had no code; was the app creation cancelled?"),
        400,
        "GitHub sent no code.",
      );
    }

    phase = "exchanging";
    print("GitHub sent the browser back; exchanging the code for the app's credentials...");
    const exchanged = await exchangeManifestCode(secret(code), {
      host: host.value,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      signal: exchangeAbort.signal,
      timeoutMs: options.exchangeTimeoutMs ?? 30_000,
    });
    if (!exchanged.ok) {
      return stop(exchanged.error, 502, "GitHub did not hand over the app's credentials.");
    }
    const created: CreatedApp = {
      credentials: exchanged.value,
      installUrl: installationUrl(exchanged.value.htmlUrl),
    };
    return {
      response: successPage(created.credentials.name, created.installUrl),
      afterSend: () => finish(ok(created)),
    };
  };

  try {
    try {
      server = await listenLoopback(handle);
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      return fail(appError("server_error", `could not listen on 127.0.0.1 (${name})`));
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      if (phase === "waiting") {
        finish(fail(appError("timeout", "nobody finished creating the app on GitHub in time")));
      }
    }, options.timeoutMs ?? DEFAULT_FLOW_TIMEOUT_MS);

    const startUrl = `${server.origin}${startPath}`;
    const open = options.openBrowser ?? defaultOpen(print);
    // Not awaited: a browser launcher that hangs must not outlive the timeout.
    void Promise.resolve()
      .then(() => open(startUrl))
      .catch(() => {
        print("Could not open a browser. Open this link to create the factory's GitHub App:");
        print(`  ${startUrl}`);
      });
    return await outcome;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    exchangeAbort.abort();
    await server?.close();
  }
}

function defaultOpen(print: (line: string) => void): (url: string) => void {
  return (url) => {
    print("Open this link in your browser to create the factory's GitHub App:");
    print(`  ${url}`);
  };
}

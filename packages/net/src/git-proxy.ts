import type {
  GitProxy,
  GitPushRecord,
  GitSession,
  GitSessionRequest,
  Result,
} from "../../workflow/src/contract.ts";
import type { NetClientOptions } from "./client.ts";
import { socketAPI } from "./socket-api.ts";

type Credential = { token: string; expiresAt: number };
type OpenRequest = GitSessionRequest & {
  /** The immutable renewal cap. Defaults to the initial expiry. */
  maxExpiresAt?: number;
};
type GitProxyClient = GitProxy & {
  open(request: OpenRequest): Promise<Result<GitSession>>;
  extend: NonNullable<GitProxy["extend"]>;
  freeze: NonNullable<GitProxy["freeze"]>;
};
type Watch = {
  id?: string;
  expiresAt: number;
  credential: GitSessionRequest["credential"];
  credentialExpiresAt: number;
  extensions: number;
  controller: AbortController;
  refresh?: NodeJS.Timeout;
  expiry?: NodeJS.Timeout;
};
const sessionID = /^[A-Za-z0-9_-]+$/;
const maxDelay = 2_147_483_647;

function isExpiry(v: unknown): v is { expiresAt: number } {
  return (
    typeof v === "object" &&
    v !== null &&
    "expiresAt" in v &&
    typeof v.expiresAt === "number" &&
    Number.isSafeInteger(v.expiresAt)
  );
}

function isSession(v: unknown): v is GitSession {
  return (
    typeof v === "object" &&
    v !== null &&
    "id" in v &&
    typeof v.id === "string" &&
    sessionID.test(v.id) &&
    "remoteUrl" in v &&
    typeof v.remoteUrl === "string" &&
    URL.canParse(v.remoteUrl) &&
    new URL(v.remoteUrl).protocol === "http:" &&
    isExpiry(v)
  );
}

function isPush(v: unknown): v is GitPushRecord {
  return (
    typeof v === "object" &&
    v !== null &&
    "ref" in v &&
    typeof v.ref === "string" &&
    "oldSha" in v &&
    typeof v.oldSha === "string" &&
    "newSha" in v &&
    typeof v.newSha === "string" &&
    "at" in v &&
    typeof v.at === "number" &&
    Number.isSafeInteger(v.at) &&
    "accepted" in v &&
    typeof v.accepted === "boolean" &&
    (v.accepted || ("reason" in v && typeof v.reason === "string"))
  );
}

const expired = () => ({
  ok: false as const,
  error: { code: "expired", message: "Git session has expired" },
});

const badRequest = (message: string) => ({
  ok: false as const,
  error: { code: "bad_request", message },
});

async function getCredential(
  credential: GitSessionRequest["credential"],
  signal: AbortSignal,
): Promise<Result<Credential>> {
  if (signal.aborted) return expired();
  try {
    const result = await credential(signal);
    if (signal.aborted) return expired();
    if (
      result.ok &&
      result.value.token &&
      Number.isSafeInteger(result.value.expiresAt) &&
      result.value.expiresAt > Date.now()
    )
      return result;
    // Providers can include upstream diagnostics and credentials in errors.
  } catch {
    // A throwing credential provider must still produce an error value.
  }
  return {
    ok: false,
    error: { code: "credential_unavailable", message: "Could not obtain a current git credential" },
  };
}

function stop(watch: Watch) {
  clearTimeout(watch.refresh);
  clearTimeout(watch.expiry);
  watch.controller.abort();
}

/** Opens scoped remotes over the owner-only socket and renews their forge
 * credentials locally. Only the returned remote belongs in a sandbox. */
export function createGitProxyClient(options: NetClientOptions): GitProxyClient {
  const { call, json } = socketAPI(options.socketPath, options.timeoutMs ?? 10_000);
  const watches = new Map<string, Watch>();
  const sessionPath = (id: string) => `/git/sessions/${encodeURIComponent(id)}`;

  function forget(watch: Watch) {
    stop(watch);
    if (watch.id && watches.get(watch.id) === watch) watches.delete(watch.id);
  }

  function expire(watch: Watch) {
    clearTimeout(watch.expiry);
    const remaining = watch.expiresAt - Date.now();
    if (remaining <= 0) {
      // The sidecar may have extended the session before this deadline.
      // Wait for the outstanding calls to return before dropping the watch.
      if (watch.extensions === 0) forget(watch);
      return;
    }
    watch.expiry = setTimeout(() => expire(watch), Math.min(remaining, maxDelay));
    watch.expiry.unref();
  }

  function refresh(id: string, watch: Watch, retry = false) {
    if (
      watch.refresh ||
      watch.controller.signal.aborted ||
      watch.credentialExpiresAt >= watch.expiresAt
    )
      return;
    const ttl = watch.credentialExpiresAt - Date.now();
    // Leave time for a second attempt. Retry a transient provider/socket
    // failure even after token expiry: the Go side fails closed in that gap.
    const delay = !retry && ttl > 0 ? Math.max(1, ttl - Math.min(60_000, ttl / 2)) : 1000;
    watch.refresh = setTimeout(
      async () => {
        const signal = watch.controller.signal;
        if (signal.aborted) return;
        const result = await getCredential(watch.credential, signal);
        if (signal.aborted) return;
        if (result.ok) {
          const sent = await call(
            "PUT",
            `${sessionPath(id)}/credential`,
            JSON.stringify(result.value),
          );
          if (signal.aborted) return;
          if (sent.ok) {
            watch.credentialExpiresAt = result.value.expiresAt;
            delete watch.refresh;
            refresh(id, watch);
            return;
          }
          if (sent.error.code === "not_found") {
            forget(watch);
            return;
          }
        }
        // Limit retries to one per second as a broker approaches expiry.
        delete watch.refresh;
        refresh(id, watch, true);
      },
      Math.min(maxDelay, delay),
    );
    watch.refresh.unref();
  }

  return {
    async open(request: OpenRequest) {
      if (!Number.isSafeInteger(request.expiresAt) || request.expiresAt <= Date.now())
        return expired();
      if (
        request.maxExpiresAt !== undefined &&
        (!Number.isSafeInteger(request.maxExpiresAt) || request.maxExpiresAt < request.expiresAt)
      )
        return badRequest("Invalid git session expiry cap");
      const watch: Watch = {
        expiresAt: request.expiresAt,
        credential: request.credential,
        credentialExpiresAt: 0,
        extensions: 0,
        controller: new AbortController(),
      };
      expire(watch);
      const credential = await getCredential(request.credential, watch.controller.signal);
      if (!credential.ok) {
        stop(watch);
        return credential;
      }
      const { runId, stage, repo, upstream, pushRefs, expiresAt, maxExpiresAt, reach } = request;
      const session = await json(
        "POST",
        "/git/sessions",
        isSession,
        JSON.stringify({
          runId,
          stage,
          repo,
          upstream,
          pushRefs,
          expiresAt,
          maxExpiresAt,
          reach,
          credential: credential.value,
        }),
      );
      if (!session.ok) {
        stop(watch);
        return session;
      }
      const { id } = session.value;
      const previous = watches.get(id);
      if (previous && !previous.controller.signal.aborted) {
        // An idempotent open can reply out of order with an extension of
        // the same session. Keep the watch that tracks pending extensions.
        stop(watch);
        previous.expiresAt = Math.max(previous.expiresAt, session.value.expiresAt);
        previous.credential = request.credential;
        previous.credentialExpiresAt = Math.max(
          previous.credentialExpiresAt,
          credential.value.expiresAt,
        );
        expire(previous);
        refresh(id, previous);
        if (previous.expiresAt <= Date.now()) return expired();
        return { ok: true, value: { ...session.value, expiresAt: previous.expiresAt } };
      }
      if (watch.controller.signal.aborted || session.value.expiresAt <= Date.now()) {
        stop(watch);
        await call("DELETE", sessionPath(id));
        return expired();
      }
      watch.id = id;
      watch.expiresAt = session.value.expiresAt;
      watch.credentialExpiresAt = credential.value.expiresAt;
      watches.set(id, watch);
      expire(watch);
      refresh(id, watch);
      return session;
    },
    async extend(id, expiresAt) {
      if (!sessionID.test(id)) return badRequest("Invalid git session ID");
      if (!Number.isSafeInteger(expiresAt)) return badRequest("Invalid git session expiry");
      const watch = watches.get(id);
      if (watch) watch.extensions++;
      const result = await json(
        "POST",
        `${sessionPath(id)}/extend`,
        (value): value is { expiresAt: number } => isExpiry(value) && value.expiresAt === expiresAt,
        JSON.stringify({ expiresAt }),
      );
      if (watch) {
        watch.extensions--;
        if (result.ok) watch.expiresAt = Math.max(watch.expiresAt, result.value.expiresAt);
        if (!watch.controller.signal.aborted) {
          expire(watch);
          refresh(id, watch);
        }
      }
      return result;
    },
    async freeze(id) {
      if (!sessionID.test(id)) return badRequest("Invalid git session ID");
      return json(
        "POST",
        `${sessionPath(id)}/freeze`,
        (v): v is { frozen: true } =>
          typeof v === "object" && v !== null && "frozen" in v && v.frozen === true,
      );
    },
    async pushes(id) {
      if (!sessionID.test(id)) return badRequest("Invalid git session ID");
      return json(
        "GET",
        `${sessionPath(id)}/pushes`,
        (v): v is GitPushRecord[] => Array.isArray(v) && v.every(isPush),
      );
    },
    async close(id) {
      if (!sessionID.test(id)) return;
      const watch = watches.get(id);
      if (watch) stop(watch);
      // close() has no error result. A lost socket reply must not turn into
      // a false acknowledgment of revocation. DELETE is safe to repeat.
      while (true) {
        const result = await call("DELETE", sessionPath(id));
        if (result.ok || result.error.code === "not_found") break;
        // Without a local watch there is no known expiry. Make one bounded DELETE.
        if (!watch) break;
        const remaining = watch.expiresAt - Date.now();
        if (remaining <= 0 && watch.extensions === 0) break;
        await new Promise((resolve) =>
          setTimeout(resolve, remaining > 0 ? Math.min(remaining, 1000) : 1000).unref(),
        );
      }
      if (watches.get(id) === watch) watches.delete(id);
    },
  };
}

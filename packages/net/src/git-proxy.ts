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
type Watch = {
  expiresAt: number;
  controller: AbortController;
  refresh?: NodeJS.Timeout;
  expiry?: NodeJS.Timeout;
};
const sessionID = /^[A-Za-z0-9_-]+$/;
const maxDelay = 2_147_483_647;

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
    "expiresAt" in v &&
    typeof v.expiresAt === "number" &&
    Number.isSafeInteger(v.expiresAt)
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

async function getCredential(
  request: GitSessionRequest,
  signal: AbortSignal,
): Promise<Result<Credential>> {
  if (signal.aborted) return expired();
  try {
    const result = await request.credential(signal);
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
export function createGitProxyClient(options: NetClientOptions): GitProxy {
  const { call, json } = socketAPI(options.socketPath, options.timeoutMs ?? 10_000);
  const watches = new Map<string, Watch>();
  const sessionPath = (id: string) => `/git/sessions/${encodeURIComponent(id)}`;

  function refresh(
    id: string,
    request: GitSessionRequest,
    watch: Watch,
    credentialExpiry: number,
    retry = false,
  ) {
    const now = Date.now();
    if (watch.controller.signal.aborted || credentialExpiry >= request.expiresAt) return;
    const ttl = credentialExpiry - now;
    // Leave time for a second attempt. Retry a transient provider/socket
    // failure even after token expiry: the Go side fails closed in that gap.
    const delay = !retry && ttl > 0 ? Math.max(1, ttl - Math.min(60_000, ttl / 2)) : 1000;
    watch.refresh = setTimeout(
      async () => {
        const signal = watch.controller.signal;
        if (signal.aborted) return;
        const result = await getCredential(request, signal);
        if (signal.aborted) return;
        if (result.ok) {
          const sent = await call(
            "PUT",
            `${sessionPath(id)}/credential`,
            JSON.stringify(result.value),
          );
          if (signal.aborted) return;
          if (sent.ok) {
            refresh(id, request, watch, result.value.expiresAt);
            return;
          }
          if (sent.error.code === "not_found") {
            stop(watch);
            watches.delete(id);
            return;
          }
        }
        // Limit retries to one per second as a broker approaches expiry.
        refresh(id, request, watch, credentialExpiry, true);
      },
      Math.min(maxDelay, delay),
    );
    watch.refresh.unref();
  }

  return {
    async open(request) {
      if (!Number.isSafeInteger(request.expiresAt) || request.expiresAt <= Date.now())
        return expired();
      const watch: Watch = { expiresAt: request.expiresAt, controller: new AbortController() };
      let id: string | undefined;
      function expire() {
        const remaining = request.expiresAt - Date.now();
        if (remaining <= 0) {
          stop(watch);
          if (id && watches.get(id) === watch) watches.delete(id);
          return;
        }
        watch.expiry = setTimeout(expire, Math.min(remaining, maxDelay));
        watch.expiry.unref();
      }
      expire();
      const credential = await getCredential(request, watch.controller.signal);
      if (!credential.ok) {
        stop(watch);
        return credential;
      }
      const { runId, stage, repo, upstream, pushRefs, expiresAt, reach } = request;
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
          reach,
          credential: credential.value,
        }),
      );
      if (!session.ok) {
        stop(watch);
        return session;
      }
      id = session.value.id;
      if (watch.controller.signal.aborted || session.value.expiresAt <= Date.now()) {
        stop(watch);
        await call("DELETE", sessionPath(id));
        return expired();
      }
      const previous = watches.get(id);
      if (previous) stop(previous);
      watches.set(id, watch);
      refresh(id, request, watch, credential.value.expiresAt);
      return session;
    },
    async pushes(id) {
      if (!sessionID.test(id))
        return { ok: false, error: { code: "bad_request", message: "Invalid git session ID" } };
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
        if (remaining <= 0) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(remaining, 1000)).unref());
      }
      if (watches.get(id) === watch) watches.delete(id);
    },
  };
}

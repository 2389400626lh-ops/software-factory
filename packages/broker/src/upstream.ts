import { signClientAssertion } from "./client-auth.ts";
import type { SigningKey } from "./keys.ts";
import { CLIENT_ASSERTION_TYPE, parseScope } from "./oauth.ts";
import { err, ok, type Result } from "./result.ts";
import { type Secret, secret } from "./secret.ts";
import { type Grant, type GrantKey, type GrantVault, grantId } from "./vault.ts";

/** An upstream MCP server and the authorization server that guards it. */
export interface UpstreamResource {
  /** Canonical URI of the MCP server: the `resource` and the token's `aud`. */
  readonly resource: string;
  /** The authorization server's issuer identifier. */
  readonly issuer: string;
  readonly tokenEndpoint: string;
  /** RFC 7009. Optional: not every upstream has one. */
  readonly revocationEndpoint?: string;
  /** RFC 7009 §2.1 allows access-token revocation to revoke the shared refresh grant. */
  readonly revocationCascadesToRefreshToken?: boolean;
  /** The broker's client id at this authorization server. */
  readonly clientId: string;
  /**
   * The longest access-token lifetime the broker accepts from this upstream.
   * A longer one is refused. This is the bound on how long a token can outlive
   * its run at a resource server that validates tokens offline, so raising it
   * is a deliberate decision per upstream. Defaults to 300 s.
   */
  readonly maxAccessTokenTtlSeconds?: number;
}

export type UpstreamErrorCode =
  /** No refresh token stored for this (issuer, subject, resource). */
  | "needs_connection"
  /** The authorization server refused the refresh token: reconnect. */
  | "grant_rejected"
  /** The authorization server refused the scope. */
  | "scope_rejected"
  /** The run ended before or while its token was being fetched. */
  | "run_ended"
  /** Network failure, timeout, 5xx, a full queue or an unusable response. */
  | "unavailable";

export interface UpstreamError {
  readonly code: UpstreamErrorCode;
  /**
   * Why, for the audit trail. Always one of this module's own fixed phrases,
   * an HTTP status, or a standard OAuth error code. Text chosen by the
   * provider never appears here: a provider that echoes request data in its
   * error would otherwise write that data into the broker's logs.
   */
  readonly detail: string;
}

export interface UpstreamToken {
  readonly accessToken: Secret;
  /** Epoch seconds. */
  readonly expiresAt: number;
  readonly scopes: readonly string[];
}

export interface UpstreamTokenRequest {
  readonly runId: string;
  readonly resource: UpstreamResource;
  readonly subject: string;
  readonly scopes: readonly string[];
}

/** What happened to a set of access tokens the broker tried to revoke. */
export interface RevocationResult {
  /** Revocations the authorization server acknowledged in this call. */
  readonly revoked: number;
  /** Revocations that failed in this call. They are kept and retried by the next call. */
  readonly failed: number;
  /**
   * Tokens that are still live upstream after this call: the failed ones, and
   * those whose upstream has no safe access-token revocation. They are forgotten only
   * when revoked or expired.
   */
  readonly pending: number;
  /** Epoch seconds: when the last pending token expires by itself. */
  readonly pendingUntil?: number;
}

/**
 * Turns stored refresh tokens into short-lived upstream access tokens.
 *
 * Tokens are cached per run, never shared between runs, so ending a run can
 * drop and revoke exactly that run's tokens. Every token ever received for a
 * run is tracked until the authorization server confirms its revocation or it
 * expires: the cache says which token to hand out, the tracking says what
 * still has to be revoked.
 */
export interface UpstreamTokenSource {
  get(request: UpstreamTokenRequest): Promise<Result<UpstreamToken, UpstreamError>>;
  /** The scopes of the stored grant, or undefined when there is none. */
  grantScopes(key: GrantKey): Promise<readonly string[] | undefined>;
  /**
   * Stores a connection's grant, replacing any earlier one, or removes it when
   * `grant` is undefined. From the moment this is called no token minted from
   * the earlier grant is handed out again, and those tokens are revoked.
   */
  replaceGrant(key: GrantKey, grant: Grant | undefined): Promise<RevocationResult>;
  /** Retain lease ids for revocation retries while any upstream issuance can still be live. */
  latestExpiry(scopes: readonly string[]): number;
  /**
   * Ends a run: cancels its queued requests, forgets its tokens and revokes
   * them where the upstream supports it. Safe to repeat; a repeat retries the
   * revocations that failed before.
   */
  revokeRun(runId: string): Promise<RevocationResult>;
}

export interface UpstreamTokenSourceOptions {
  readonly vault: GrantVault;
  /** Signs the broker's `private_key_jwt` assertions to upstream authorization servers. */
  readonly clientKey: SigningKey;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Also apply current deployment policy to credentials recovered from an older journal. */
  readonly skipAccessRevocation?: (resource: UpstreamResource) => boolean;
  /** Epoch seconds. */
  readonly now: () => number;
  /** A cached token with less than this left is refreshed instead. Defaults to 15 s. */
  readonly minRemainingSeconds?: number;
  /** How long one request to the authorization server may take. Defaults to 5000 ms. */
  readonly requestTimeoutMs?: number;
  /**
   * How long a request may wait for its connection's turn before it is refused.
   * Defaults to `requestTimeoutMs`, so a caller waits at most twice that.
   */
  readonly maxQueueWaitMs?: number;
  /** Most requests that may wait on one connection. Defaults to 64. */
  readonly maxQueuedPerConnection?: number;
  /** Most requests one run may have waiting on one connection. Defaults to 8. */
  readonly maxQueuedPerRun?: number;
}

/** One access token the authorization server handed out for a run. */
export interface IssuanceJournal {
  list(): Issuance[];
  put(row: Issuance): void;
  delete(id: string): void;
}

export interface Issuance {
  readonly id: string;
  readonly runId: string;
  readonly accessToken: Secret;
  /** Epoch seconds. */
  readonly expiresAt: number;
  readonly resource: UpstreamResource;
  /** The connection it was minted from. */
  readonly grant: string;
}

interface CacheEntry {
  readonly token: UpstreamToken;
  readonly issuance: Issuance;
}

type TokenResult = Result<UpstreamToken, UpstreamError>;

interface Waiter {
  /** Undefined for the broker's own work (a grant write), which is never refused. */
  readonly runId: string | undefined;
  /** Does the work. Never rejects. */
  readonly run: () => Promise<void>;
  /** Called instead of `run` when the work is given up before it starts. */
  readonly refuse: (error: UpstreamError) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface Queue {
  busy: boolean;
  readonly waiting: Waiter[];
}

/** RFC 6749 §5.2 and RFC 8707 error codes. Anything else a provider sends is not repeated. */
const OAUTH_ERROR_CODES = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "invalid_target",
  "server_error",
  "temporarily_unavailable",
]);

const DEFAULT_MAX_ACCESS_TOKEN_TTL_SECONDS = 300;

function fail(code: UpstreamErrorCode, detail: string): Result<never, UpstreamError> {
  return err({ code, detail });
}

export function createUpstreamTokenSource(
  options: UpstreamTokenSourceOptions,
): UpstreamTokenSource {
  const { vault, clientKey, now } = options;
  const minRemaining = options.minRemainingSeconds ?? 15;
  const timeoutMs = options.requestTimeoutMs ?? 5000;
  const maxQueueWaitMs = options.maxQueueWaitMs ?? timeoutMs;
  const maxQueued = options.maxQueuedPerConnection ?? 64;
  const maxQueuedPerRun = options.maxQueuedPerRun ?? 8;

  /** run id -> cache key -> the token to hand out */
  const cache = new Map<string, Map<string, CacheEntry>>();
  /** run id -> every token received for it that is neither revoked nor expired */
  const outstanding = new Map<string, Set<Issuance>>();
  /** Runs that ended: nothing is fetched or cached for them again. */
  const endedRuns = new Set<string>();
  /**
   * connection -> how many times its grant changed. A token is only cached,
   * and a rotated refresh token only stored, if the connection's grant is
   * still the one the refresh started from.
   */
  const versions = new Map<string, number>();
  /**
   * One refresh at a time per connection. Refresh tokens rotate; two refreshes
   * racing with the same token look like theft to the authorization server,
   * which then revokes the whole grant.
   */
  const queues = new Map<string, Queue>();
  /** Identical requests of one run share one refresh. */
  const inFlight = new Map<string, Promise<TokenResult>>();

  function versionOf(connection: string): number {
    return versions.get(connection) ?? 0;
  }

  // ---- the per-connection queue -------------------------------------------

  function start(connection: string, queue: Queue, waiter: Waiter): void {
    queue.busy = true;
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    void waiter.run().then(() => {
      const next = queue.waiting.shift();
      if (next !== undefined) {
        start(connection, queue, next);
        return;
      }
      queue.busy = false;
      if (queues.get(connection) === queue) queues.delete(connection);
    });
  }

  function giveUp(queue: Queue, waiter: Waiter, error: UpstreamError): void {
    const index = queue.waiting.indexOf(waiter);
    if (index === -1) return;
    queue.waiting.splice(index, 1);
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    waiter.refuse(error);
  }

  function queueFor(connection: string): Queue {
    let queue = queues.get(connection);
    if (queue === undefined) {
      queue = { busy: false, waiting: [] };
      queues.set(connection, queue);
    }
    return queue;
  }

  /**
   * Runs a run's token request when its connection is free. The request is
   * refused at once when too many are waiting, refused if its turn does not
   * come within `maxQueueWaitMs`, and cancelled if its run ends first. Once
   * started it is never cut short by the time it spent waiting: it gets the
   * full `requestTimeoutMs`, because abandoning a refresh halfway can lose the
   * rotated refresh token.
   */
  function enqueue(
    connection: string,
    runId: string,
    task: () => Promise<TokenResult>,
  ): Promise<TokenResult> {
    const queue = queueFor(connection);
    const mine = queue.waiting.filter((waiter) => waiter.runId === runId).length;
    if (queue.waiting.length >= maxQueued || mine >= maxQueuedPerRun) {
      return Promise.resolve(fail("unavailable", "too many requests waiting on this connection"));
    }
    return new Promise((settle) => {
      const waiter: Waiter = {
        runId,
        run: () =>
          task()
            .catch(() => fail("unavailable", "refresh failed unexpectedly"))
            .then(settle),
        refuse: (error) => settle(err(error)),
      };
      if (!queue.busy) {
        start(connection, queue, waiter);
        return;
      }
      waiter.timer = setTimeout(
        () =>
          giveUp(queue, waiter, {
            code: "unavailable",
            detail: "waited too long for this connection",
          }),
        maxQueueWaitMs,
      );
      queue.waiting.push(waiter);
    });
  }

  /**
   * Runs the broker's own work on a connection (a grant write) as soon as the
   * request in flight has finished, ahead of everything that is waiting.
   */
  function exclusive(connection: string, work: () => Promise<void>): Promise<void> {
    const queue = queueFor(connection);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        runId: undefined,
        run: () => work().then(resolve, reject),
        refuse: () => undefined,
      };
      if (queue.busy) queue.waiting.unshift(waiter);
      else start(connection, queue, waiter);
    });
  }

  // ---- talking to the authorization server ---------------------------------

  async function post(
    url: string,
    resource: UpstreamResource,
    params: Record<string, string>,
  ): Promise<Response> {
    const assertion = await signClientAssertion(clientKey, {
      clientId: resource.clientId,
      audience: resource.issuer,
      now: now(),
    });
    const body = new URLSearchParams({
      ...params,
      client_id: resource.clientId,
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      client_assertion: assertion,
    });
    return options.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  /** RFC 7009. Reports whether the authorization server acknowledged the revocation. */
  async function revoke(resource: UpstreamResource, token: Secret): Promise<boolean> {
    if (resource.revocationEndpoint === undefined) return false;
    try {
      const response = await post(resource.revocationEndpoint, resource, {
        token: token.expose(),
        token_type_hint: "access_token",
      });
      void response.body?.cancel().catch(() => undefined);
      return response.ok;
    } catch {
      return false;
    }
  }

  // ---- tracking what was issued --------------------------------------------

  function remember(issuance: Issuance): void {
    let perRun = outstanding.get(issuance.runId);
    if (perRun === undefined) {
      perRun = new Set();
      outstanding.set(issuance.runId, perRun);
    }
    perRun.add(issuance);
  }

  for (const issuance of vault.journal?.list() ?? []) {
    if (issuance.expiresAt > now()) remember(issuance);
    else vault.journal?.delete(issuance.id);
  }

  function forget(issuance: Issuance): void {
    const perRun = outstanding.get(issuance.runId);
    if (perRun === undefined) return;
    vault.journal?.delete(issuance.id);
    perRun.delete(issuance);
    if (perRun.size === 0) outstanding.delete(issuance.runId);
  }

  /** Drops tokens that expired on their own: there is nothing left to revoke. */
  function prune(runId: string): void {
    const at = now();
    for (const issuance of [...(outstanding.get(runId) ?? [])]) {
      if (issuance.expiresAt <= at) forget(issuance);
    }
  }

  /**
   * Revokes tokens the broker will not hand out again. One that cannot be
   * revoked now stays tracked, so ending its run (or ending it again) retries.
   */
  async function retire(issuances: readonly Issuance[]): Promise<RevocationResult> {
    const at = now();
    const live = issuances.filter((issuance) => issuance.expiresAt > at);
    for (const issuance of issuances) if (issuance.expiresAt <= at) forget(issuance);
    const outcomes = await Promise.all(
      live.map(async (issuance) => {
        const { resource } = issuance;
        const attempted =
          resource.revocationEndpoint !== undefined &&
          !resource.revocationCascadesToRefreshToken &&
          !options.skipAccessRevocation?.(resource);
        const done = attempted && (await revoke(resource, issuance.accessToken));
        if (done) forget(issuance);
        return { issuance, attempted, done };
      }),
    );
    const left = outcomes.filter((outcome) => !outcome.done).map((outcome) => outcome.issuance);
    return {
      revoked: outcomes.length - left.length,
      failed: outcomes.filter(({ attempted, done }) => attempted && !done).length,
      pending: left.length,
      ...(left.length === 0
        ? {}
        : { pendingUntil: Math.max(...left.map((issuance) => issuance.expiresAt)) }),
    };
  }

  /** Makes every cached token of a connection unusable, for all runs, synchronously. */
  function invalidate(connection: string): Issuance[] {
    versions.set(connection, versionOf(connection) + 1);
    const dropped = [...outstanding.values()].flatMap((entries) =>
      [...entries].filter((row) => row.grant === connection),
    );
    for (const [runId, perRun] of cache) {
      for (const [cacheKey, entry] of perRun) {
        if (entry.issuance.grant !== connection) continue;
        perRun.delete(cacheKey);
      }
      if (perRun.size === 0) cache.delete(runId);
    }
    return dropped;
  }

  // ---- the refresh ----------------------------------------------------------

  async function refresh(
    key: GrantKey,
    request: UpstreamTokenRequest,
    version: number,
  ): Promise<Result<CacheEntry, UpstreamError>> {
    const connection = grantId(key);
    const grant = await vault.get(key);
    if (grant === undefined) return fail("needs_connection", "no stored grant");
    const scopes = [...request.scopes].sort();
    if (scopes.some((scope) => !grant.scopes.includes(scope))) {
      return fail("scope_rejected", "the connection was not granted this scope");
    }
    // RFC 6749 §6: a refresh without `scope` returns everything the grant has.
    // Asking for "nothing" from a scoped grant would therefore widen, not narrow.
    if (scopes.length === 0 && grant.scopes.length > 0) {
      return fail("scope_rejected", "an empty scope would widen to the grant");
    }
    let response: Response;
    let body: unknown;
    try {
      response = await post(request.resource.tokenEndpoint, request.resource, {
        grant_type: "refresh_token",
        refresh_token: grant.refreshToken.expose(),
        // RFC 8707: bind the access token to this one MCP server.
        resource: request.resource.resource,
        ...(scopes.length > 0 ? { scope: scopes.join(" ") } : {}),
      });
      body = await response.json();
    } catch {
      return fail("unavailable", "token endpoint unreachable or not JSON");
    }
    if (typeof body !== "object" || body === null) {
      return fail("unavailable", "token endpoint returned a non-object");
    }
    const fields = body as Record<string, unknown>;
    // The connection's grant may have been replaced while the request was out.
    const current = () => versionOf(connection) === version;

    if (!response.ok) {
      const status = `http_${response.status}`;
      if (fields.error === "invalid_grant") {
        // The refresh token is dead. Keeping it would only repeat the failure,
        // and tokens other runs got from it should not be handed out either.
        if (current()) {
          const dropped = invalidate(connection);
          await vault.delete(key);
          await retire(dropped);
        }
        return fail("grant_rejected", "invalid_grant");
      }
      if (fields.error === "invalid_scope") return fail("scope_rejected", "invalid_scope");
      const known = typeof fields.error === "string" && OAUTH_ERROR_CODES.has(fields.error);
      return fail("unavailable", known ? `${status} ${fields.error}` : status);
    }

    // Store a rotated refresh token before anything else can fail: losing it
    // would strand the connection. A replaced grant is not overwritten.
    if (current() && typeof fields.refresh_token === "string" && fields.refresh_token.length > 0) {
      await vault.put(key, { refreshToken: secret(fields.refresh_token), scopes: grant.scopes });
    }
    const accessToken = fields.access_token;
    const expiresIn = fields.expires_in;
    if (typeof accessToken !== "string" || accessToken.length === 0) {
      return fail("unavailable", "no access_token in response");
    }
    const maxTtl =
      request.resource.maxAccessTokenTtlSeconds ?? DEFAULT_MAX_ACCESS_TOKEN_TTL_SECONDS;
    const lifetime =
      typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn >= 1
        ? Math.floor(expiresIn)
        : undefined;
    // From here on a live token exists upstream. Whatever is decided about it,
    // it is tracked until it is revoked or expires.
    const issuance: Issuance = {
      id: crypto.randomUUID(),
      runId: request.runId,
      accessToken: secret(accessToken),
      expiresAt: now() + (lifetime ?? maxTtl),
      resource: request.resource,
      grant: connection,
    };
    remember(issuance);
    vault.journal?.put(issuance);
    const refuse = async (
      code: UpstreamErrorCode,
      detail: string,
    ): Promise<Result<never, UpstreamError>> => {
      await retire([issuance]);
      return fail(code, detail);
    };

    if (typeof fields.token_type !== "string" || fields.token_type.toLowerCase() !== "bearer") {
      return refuse("unavailable", "unsupported token_type");
    }
    if (lifetime === undefined) {
      // Without a lifetime the broker cannot bound the token, so it refuses it.
      return refuse("unavailable", "no usable expires_in in response");
    }
    if (lifetime > maxTtl) {
      return refuse("unavailable", "access token outlives the bound set for this upstream");
    }
    // RFC 6749 §5.1: an omitted scope means "as requested". One that is
    // present must be a string naming nothing beyond what was asked.
    let granted = scopes;
    if (fields.scope !== undefined) {
      if (typeof fields.scope !== "string") {
        return refuse("scope_rejected", "upstream returned a scope that is not a string");
      }
      const parsed = parseScope(fields.scope);
      if (parsed === undefined || parsed.some((scope) => !scopes.includes(scope))) {
        return refuse("scope_rejected", "upstream granted more than was asked");
      }
      granted = parsed.sort();
    }
    if (endedRuns.has(request.runId)) return refuse("run_ended", "run ended during refresh");
    if (!current()) return refuse("unavailable", "connection changed during refresh");
    return ok({
      token: { accessToken: issuance.accessToken, expiresAt: issuance.expiresAt, scopes: granted },
      issuance,
    });
  }

  function usable(runId: string, cacheKey: string): UpstreamToken | undefined {
    const entry = cache.get(runId)?.get(cacheKey);
    if (entry === undefined || entry.token.expiresAt - now() < minRemaining) return undefined;
    return entry.token;
  }

  return {
    get(request) {
      if (endedRuns.has(request.runId)) {
        return Promise.resolve(fail("run_ended", "run ended"));
      }
      const key: GrantKey = {
        issuer: request.resource.issuer,
        subject: request.subject,
        resource: request.resource.resource,
      };
      const connection = grantId(key);
      const cacheKey = JSON.stringify([connection, [...request.scopes].sort()]);
      const cached = usable(request.runId, cacheKey);
      if (cached !== undefined) return Promise.resolve(ok(cached));

      const flight = JSON.stringify([request.runId, cacheKey]);
      const joined = inFlight.get(flight);
      if (joined !== undefined) return joined;

      const pending = enqueue(connection, request.runId, async () => {
        // The run may have ended while this request waited its turn.
        if (endedRuns.has(request.runId)) return fail("run_ended", "run ended");
        // Another caller may have refreshed while this one waited.
        const fresh = usable(request.runId, cacheKey);
        if (fresh !== undefined) return ok(fresh);
        const result = await refresh(key, request, versionOf(connection));
        if (!result.ok) return result;
        let perRun = cache.get(request.runId);
        if (perRun === undefined) {
          perRun = new Map();
          cache.set(request.runId, perRun);
        }
        // A token this replaces (an early refresh) stays tracked until it
        // expires, so the run's teardown still revokes it.
        perRun.set(cacheKey, result.value);
        prune(request.runId);
        return ok(result.value.token);
      });
      inFlight.set(flight, pending);
      void pending.then(() => {
        if (inFlight.get(flight) === pending) inFlight.delete(flight);
      });
      return pending;
    },

    async grantScopes(key) {
      return (await vault.get(key))?.scopes;
    },

    async replaceGrant(key, grant) {
      const connection = grantId(key);
      // Synchronously, before anything is awaited: cached tokens of the old
      // grant stop being handed out, and a refresh in flight will discard
      // what it gets.
      const dropped = invalidate(connection);
      // The write takes the connection's turn, so it cannot interleave with a
      // refresh that is storing a rotated token.
      await exclusive(connection, async () => {
        if (grant === undefined) await vault.delete(key);
        else await vault.put(key, { refreshToken: grant.refreshToken, scopes: [...grant.scopes] });
      });
      return retire(dropped);
    },

    latestExpiry(scopes) {
      let expiry = 0;
      for (const scope of scopes) {
        for (const issuance of outstanding.get(scope) ?? [])
          expiry = Math.max(expiry, issuance.expiresAt);
      }
      return expiry;
    },

    async revokeRun(runId) {
      endedRuns.add(runId);
      for (const queue of queues.values()) {
        for (const waiter of queue.waiting.filter((entry) => entry.runId === runId)) {
          giveUp(queue, waiter, { code: "run_ended", detail: "run ended" });
        }
      }
      cache.delete(runId);
      return retire([...(outstanding.get(runId) ?? [])]);
    },
  };
}

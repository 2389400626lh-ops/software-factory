/**
 * The connection preflight (P2-24): before an agent attempt may start, the engine asks the
 * `ConnectionPreflight` (contract.ts) whether the run's actor has every connection the stage's
 * profile needs. This file holds what the decider, the domain and the engine share; the decider
 * stays pure.
 *
 * How one check runs:
 *
 * 1. The decider, about to offer an attempt whose profile grants MCP servers, records
 *    `run.status_changed` to `queued` with reason `checking_connections` instead, and sets a
 *    timer due at once (`<run>:preflight:<stage>:<attempt>:<n>`, purpose `wait`). The run's
 *    current step is `preflight`, which no worker can claim.
 * 2. The fired timer becomes an outbox row (a `PreflightJob`, as the revert watch's search does:
 *    nothing is applied, so no `effect.*` is recorded). The engine delivers that row itself
 *    (`workflowEngine` wraps `core.dispatch`), calling `ConnectionPreflight.check`.
 * 3. The result comes back as a `preflight_result` command, decided in the transaction that
 *    finishes the row:
 *    - nothing missing: the attempt is offered (`queued`, `waiting_for_agent_slot`), as today;
 *    - something missing: the run is blocked `needs_connection`, with `blocked.connection` naming
 *      the first missing server, and a recheck timer is set;
 *    - the check couldn't run: a retry timer is set, with a backoff. The attempt doesn't start
 *      and the run isn't blocked (a blocked run stays blocked, and checks again at its recheck).
 *      A process started without the checker answers so too (`preflight_unavailable`, P2-F38):
 *      a requirement the log holds is never dropped because nothing is there to check it.
 *
 * What triggers a recheck of a blocked run, all through the same timer:
 * - time: every `recheckMs` (default one minute) while the run is blocked;
 * - a connection observation: `engine.connectionsChanged()`, which whoever stores a grant calls
 *   (`factory connect`, the broker's `connect`), pulls the pending recheck forward to now;
 * - a person's `retry` on the blocked run.
 *
 * A check is read-only and idempotent, so a redelivered row just checks again. Only the result of
 * the latest timer counts: an older one is dropped.
 */
import type { ErrorInfo, StageInstance } from "@agentrail/contracts";
import type { ConnectionPreflight, MissingConnection, RequiredConnection } from "./contract.ts";

/** One upstream server behind an MCP grant: where it is, and the scopes the factory uses there. */
export type ConnectionServer = { resource: string; scopes?: readonly string[] };

/** A connection a stage needs, with the MCP grant's server name it came from. */
export type ConnectionNeed = RequiredConnection & { server: string };

/** What the decider reads about the preflight. Pure: a table and three durations. */
export type PreflightRules = {
  /**
   * The upstream server an MCP grant's `server` names. Undefined: the deployment has no such
   * server; the check is asked about the name itself, and answers `unknown_resource`.
   */
  server(name: string): ConnectionServer | undefined;
  /** How often a run blocked `needs_connection` checks again. Default 60 s. */
  recheckMs?: number;
  /** The first wait after a check that couldn't run; it doubles up to `maxRetryMs`. Default 5 s. */
  retryMs?: number;
  /** Default 5 minutes. */
  maxRetryMs?: number;
};

export type PreflightOptions = PreflightRules & {
  check: ConnectionPreflight;
  /**
   * The run's actor: whose connections count (the broker's `bot:<team>`). Default: the agent
   * identity, as `<kind>:<id>`.
   */
  actor?: string | ((run: { runId: string }) => string);
  /** The longest one check may take before it counts as one that couldn't run. Default 30 s. */
  timeoutMs?: number;
};

export const PREFLIGHT_RECHECK_MS = 60_000;
export const PREFLIGHT_RETRY_MS = 5_000;
export const PREFLIGHT_MAX_RETRY_MS = 300_000;
export const PREFLIGHT_TIMEOUT_MS = 30_000;

/** The `run.status_changed` reason of a run whose next attempt waits for its connection check. */
export const CHECKING_CONNECTIONS = "checking_connections";

/** The outbox row of one check: the timer that asked for it names the attempt and the check. */
export type PreflightJob = { preflight: true; runId: string; timerId: string };

export const isPreflightJob = (job: unknown): job is PreflightJob =>
  typeof job === "object" && job !== null && (job as { preflight?: unknown }).preflight === true;

/** A check's result as the `preflight_result` command carries it. */
export type PreflightResultBody =
  | { ok: true; missing: MissingConnection[] }
  | { ok: false; error: ErrorInfo }
  /** The run had moved on when the row was delivered: nothing was checked. */
  | { skipped: true };

export const preflightTimerId = (runId: string, stage: StageInstance, n: number) =>
  `${runId}:preflight:${stage.id}${stage.iteration ? ":i" + stage.iteration : ""}:${stage.attempt}:${n}`;

/** The attempt and the check number a preflight timer names, or undefined for any other timer. */
export function parsePreflightTimer(
  timerId: string,
): { stage: StageInstance; n: number } | undefined {
  const m = /:preflight:([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)?)(?::i(\d+))?:(\d+):(\d+)$/.exec(
    timerId,
  );
  if (!m) return undefined;
  return {
    stage: { id: m[1] as string, attempt: Number(m[3]), ...(m[2] && { iteration: Number(m[2]) }) },
    n: Number(m[4]),
  };
}

const NAME = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/;

/**
 * A `Name` (common.schema.json) for a server the engine knows only by its resource URI, for
 * `blocked.connection`: the URI's host (else the text itself), lowercased, with every other
 * character a `-`. Always a valid `Name`; `unknown` when nothing usable is left.
 */
export function connectionName(resource: string): string {
  if (NAME.test(resource)) return resource;
  const host = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?([^/?#:]+)/i.exec(resource)?.[1] ?? resource;
  const name = host
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .slice(0, 63)
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/, "");
  return NAME.test(name) ? name : "unknown";
}

/**
 * The connections a profile's MCP grants need: one per upstream resource, with the scopes of
 * every grant that names it. A grant whose server the deployment doesn't have is asked about by
 * its own name.
 */
export function needsOf(
  grants: readonly { server: string }[] | undefined,
  rules: Pick<PreflightRules, "server">,
): ConnectionNeed[] {
  const needs = new Map<string, ConnectionNeed>();
  for (const grant of grants ?? []) {
    const server = rules.server(grant.server);
    const resource = server?.resource ?? grant.server;
    const before = needs.get(resource);
    const scopes = [...new Set([...(before?.scopes ?? []), ...(server?.scopes ?? [])])];
    needs.set(resource, { server: before?.server ?? grant.server, resource, scopes });
  }
  return [...needs.values()];
}

/** What a check returned, kept only where it is a well-formed `MissingConnection`. */
export function missingOf(value: unknown): MissingConnection[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: MissingConnection[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return undefined;
    const m = item as Record<string, unknown>;
    if (typeof m.resource !== "string" || m.resource === "") return undefined;
    const reason =
      m.reason === "insufficient_scope" || m.reason === "unknown_resource"
        ? m.reason
        : "needs_connection";
    const scopes = Array.isArray(m.missingScopes)
      ? m.missingScopes.filter((s): s is string => typeof s === "string" && s !== "")
      : [];
    out.push({
      resource: m.resource,
      subject: typeof m.subject === "string" ? m.subject : "",
      // Whose grant it would be (Wave 3b): the requester's own, or the team's (absent: team).
      ...(m.scope === "own" || m.scope === "team" ? { scope: m.scope } : {}),
      reason,
      ...(scopes.length > 0 ? { missingScopes: scopes } : {}),
    });
  }
  return out;
}

const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Runs one check, bounded by `timeoutMs`. Never rejects: a throw, a timeout and a malformed
 * answer are all a check that couldn't run, which the decider retries.
 */
export async function checkConnections(
  preflight: ConnectionPreflight,
  input: Parameters<ConnectionPreflight["check"]>[0],
  timeoutMs: number,
): Promise<Extract<PreflightResultBody, { ok: boolean }>> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Extract<PreflightResultBody, { ok: false }>>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({
        ok: false,
        error: {
          code: "preflight_timeout",
          message: `The connection check didn't answer within ${Math.round(timeoutMs / 1000)} s.`,
        },
      });
    }, timeoutMs);
  });
  try {
    const answered = (async () => {
      const r = await preflight.check(input, controller.signal);
      if (!r.ok)
        return {
          ok: false as const,
          error: {
            code: String(r.error?.code ?? "preflight_failed"),
            message: String(r.error?.message ?? "The connection check failed.").slice(0, 500),
          },
        };
      const missing = missingOf(r.value);
      return missing
        ? { ok: true as const, missing }
        : {
            ok: false as const,
            error: {
              code: "preflight_invalid",
              message: "The connection check's answer is malformed.",
            },
          };
    })().catch((error: unknown) => ({
      ok: false as const,
      error: { code: "preflight_threw", message: text(error).slice(0, 500) },
    }));
    return await Promise.race([answered, late]);
  } finally {
    clearTimeout(timer);
  }
}

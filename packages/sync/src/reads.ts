/**
 * What a read replica may answer, and to whom (ADR-0013, "Who may replicate" and "A replica's
 * baseline"; re-check problem 9). A replica holds the whole log, so its own server is never a
 * second door to it:
 *
 * - **Its owner only, proved.** A request is served only when it arrived on the owner's 0600
 *   socket or in a `factory login` session. Plain loopback proves nothing (any local process
 *   reaches it), and a replica never serves the tailnet.
 * - **Nothing before the baseline.** Until the replica holds the `start` commit, every route
 *   but health answers 503 `replica_syncing`, naming the coordinator to read from meanwhile.
 * - **No actions.** Every route that isn't a read answers 403 `read_only_replica`.
 * - **Events as the viewer may see them.** Each event is decided as it is sent, with the
 *   viewer's rights as the directory stands after that event, on lists and on open streams
 *   alike (ADR-0015, "Event disclosure").
 *
 * This is the rule, not the server: P2-21 mounts it in `packages/server`, which owns the owner
 * socket, the login sessions and the SSE framing.
 */
import type {
  AccessError,
  AuthChannel,
  EventDisclosureRule,
  EventEnvelope,
  NodeId,
  NodeView,
} from "@agentrail/contracts";
import type { ReplicaLog, ReplicaStatus } from "./contract.ts";

export type ReplicaReadsOptions = {
  /** This replica's node id. */
  node: NodeId;
  log: Pick<ReplicaLog, "baseline" | "authority">;
  /**
   * The replicator's status, for the banner. Its `syncedAt` is the last page's time, which the
   * replicator keeps across restarts (`ReplicatorSettings.synced`): a copy started while its
   * coordinator is away reports its real age, and only one that never had a page reports none.
   */
  status: () => ReplicaStatus;
  /** Where the coordinator's own API is, when known: where to read meanwhile, and to act. */
  coordinatorUrl?: string;
  /** ADR-0015's disclosure table. Event types it doesn't name are sent as stored. */
  disclosure: readonly EventDisclosureRule[];
};

/** How a request reached the replica's server, as its listener proved it. */
export type ReplicaRequest = {
  /** Absent: the listener couldn't say. */
  via?: AuthChannel;
  method: string;
  /** The health route, which says `baseline: "copying"` rather than refusing. */
  health?: boolean;
};

export type ReplicaAdmission =
  | { ok: true; via: "owner_socket" | "owner_session" }
  | { ok: false; status: 401 | 403 | 503; body: AccessError };

/** What a viewer may see right now: `read`, and `read_restricted`. */
export type ViewerRights = { read: boolean; restricted: boolean };

const READS = new Set(["GET", "HEAD"]);

/** Replaces every `identities` list in a payload with an empty one. */
function withoutIdentities(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutIdentities);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      key === "identities" && Array.isArray(inner) ? [] : withoutIdentities(inner),
    ]),
  );
}

/**
 * One event as a viewer gets it: unchanged for whoever may `read_restricted`, otherwise as the
 * table says. Undefined: not sent. The stored event is never changed.
 */
export function discloseEvent(
  event: EventEnvelope,
  rules: readonly EventDisclosureRule[],
  restricted: boolean,
): EventEnvelope | undefined {
  if (restricted) return event;
  const rule = rules.find((candidate) => candidate.type === event.type);
  if (!rule || rule.withoutRestricted === "as_stored") return event;
  if (rule.withoutRestricted === "omitted") return undefined;
  return { ...event, payload: withoutIdentities(event.payload) } as EventEnvelope;
}

export function replicaReads(options: ReplicaReadsOptions) {
  const { log, status, disclosure } = options;

  async function coordinator(): Promise<{ node: string; url?: string } | undefined> {
    const state = await log.authority();
    const node =
      (state.state === "replica" ? state.following?.coordinator : undefined) ??
      status().coordinator;
    if (node === undefined) return undefined;
    return { node, ...(options.coordinatorUrl ? { url: options.coordinatorUrl } : {}) };
  }

  async function refuse(
    code: AccessError["code"],
    statusCode: 401 | 403 | 503,
    error: string,
    named = true,
  ): Promise<ReplicaAdmission> {
    const where = named ? await coordinator() : undefined;
    return {
      ok: false,
      status: statusCode,
      body: { ok: false, error, code, ...(where ? { coordinator: where } : {}) },
    };
  }

  return {
    /** Whether a request may be answered at all. Call it before any route reads the log. */
    async admit(request: ReplicaRequest): Promise<ReplicaAdmission> {
      const { via } = request;
      if (via !== "owner_socket" && via !== "owner_session")
        return refuse(
          "unauthenticated",
          401,
          "a replica answers only its owner: use the owner socket, or sign in with `factory login`",
          false,
        );
      if (!READS.has(request.method.toUpperCase()))
        return refuse(
          "read_only_replica",
          403,
          "this node is a read-only replica: act on the coordinator",
        );
      if (!request.health && !(await log.baseline()))
        return refuse(
          "replica_syncing",
          503,
          "this replica is still copying the coordinator's history: read from the coordinator meanwhile",
        );
      return { ok: true, via };
    },

    /** `HealthResponse.node`: the replica banner. */
    async node(): Promise<NodeView> {
      const state = await log.authority();
      const following = state.state === "replica" ? state.following : undefined;
      const now = status();
      const named = following?.coordinator ?? now.coordinator;
      return {
        id: options.node,
        role: "replica",
        ...(now.readiness && { ready: now.readiness.ready, readiness: now.readiness }),
        ...(named === undefined ? {} : { coordinator: named }),
        ...(options.coordinatorUrl ? { coordinatorUrl: options.coordinatorUrl } : {}),
        ...(following ? { epoch: following.epoch } : {}),
        ...(now.syncedAt === undefined ? {} : { syncedAt: new Date(now.syncedAt).toISOString() }),
        ...(now.lagCommits === undefined ? {} : { lagCommits: now.lagCommits }),
        baseline: (await log.baseline()) ? "complete" : "copying",
      };
    },

    /** One event as a viewer with these rights gets it. Undefined: not sent. */
    disclose: (event: EventEnvelope, rights: ViewerRights) =>
      rights.read ? discloseEvent(event, disclosure, rights.restricted) : undefined,

    /**
     * A stream of events as one viewer gets them, for a list or an open SSE connection.
     * `rights` is asked per event, after that event, so a role that changes mid-stream counts
     * from the next event on. The stream ends when the viewer may no longer `read`.
     */
    async *events(
      source: AsyncIterable<EventEnvelope>,
      rights: (after: EventEnvelope) => ViewerRights | Promise<ViewerRights>,
    ): AsyncGenerator<EventEnvelope, void, void> {
      for await (const event of source) {
        const now = await rights(event);
        if (!now.read) return;
        const shown = discloseEvent(event, disclosure, now.restricted);
        if (shown) yield shown;
      }
    },
  };
}

export type ReplicaReads = ReturnType<typeof replicaReads>;

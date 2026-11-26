import { type BrokerLease, leaseCap, validLeaseId } from "./lease.ts";

export type RunStatus = "active" | "unknown" | "ended" | "jti_mismatch";

/**
 * What a lease renewal did (P2-F27). `renewed`: the broker's deadline for the lease is now
 * `expiresAt` (epoch seconds), the later of the one it had and the one asked for, within the
 * lease's cap: the deadline its tokens are checked against, which may be earlier than the one
 * asked for. `no_token`: no token was registered under the lease yet, so the broker holds no
 * deadline for it (the first token brings the lease's own). `ended`: the run ended, the lease was
 * revoked, or its deadline passed; nothing revives it.
 */
export type LeaseRenewal =
  | { readonly status: "renewed"; readonly expiresAt: number }
  | { readonly status: "no_token" }
  | { readonly status: "ended" };

export interface RunRegistration {
  readonly runId: string;
  readonly jti: string;
  readonly exp: number;
  readonly lease?: BrokerLease;
}

export interface RunRegistry {
  register(run: RunRegistration): "registered" | "ended";
  end(runId: string, upstreamExpiry?: number): boolean;
  status(runId: string, jti: string, leaseId?: string, exp?: number): RunStatus;
  revokeLease(runId: string, leaseId: BrokerLease["id"]): void;
  leaseIds(runId: string): string[];
  leaseDeadline(runId: string, id: string): number;
  renewLease(runId: string, id: string, expiresAt: number, now: number): LeaseRenewal;
  leasesForToken(jti: string): { runId: string; leaseId: string }[];
}

export interface RunRecord {
  ended: boolean;
  upstreamExpiry?: number;
  tokens: Map<string, { exp: number; leaseId?: string }>;
  leases: { id: string; cap: number; expiresAt: number; revoked: boolean; tokenIds: string[] }[];
}

/** Single coordinator writer. Each set atomically replaces a whole run record. */
export interface RunStore {
  get(runId: string): RunRecord | undefined;
  set(runId: string, record: RunRecord): void;
  entries(): Iterable<[string, RunRecord]>;
}

export function createRunRegistry(store: RunStore = new Map<string, RunRecord>()): RunRegistry {
  function read(runId: string): RunRecord {
    return structuredClone(store.get(runId) ?? { ended: false, tokens: new Map(), leases: [] });
  }
  return {
    register({ runId, jti, exp, lease }) {
      const entry = read(runId);
      if (entry.ended) return "ended";
      if (lease !== undefined) {
        if (!validLeaseId(lease.id)) throw new TypeError("invalid lease id");
        const cap = leaseCap(lease);
        const previous = entry.leases.find(({ id }) => id === lease.id);
        if (exp > cap || previous?.revoked || (previous && previous.cap !== cap)) return "ended";
        if (previous) {
          previous.expiresAt = Math.max(previous.expiresAt, Math.min(cap, lease.expiresAt));
          if (!previous.tokenIds.includes(jti)) previous.tokenIds.push(jti);
        } else
          entry.leases.push({
            id: lease.id,
            cap,
            expiresAt: Math.min(cap, lease.expiresAt),
            revoked: false,
            tokenIds: [jti],
          });
      }
      const previous = entry.tokens.get(jti);
      if (previous && (previous.leaseId !== lease?.id || previous.exp !== exp)) return "ended";
      entry.tokens.set(jti, { exp, ...(lease && { leaseId: lease.id }) });
      store.set(runId, entry);
      return "registered";
    },
    end(runId, upstreamExpiry) {
      const known = store.get(runId) !== undefined;
      const entry = read(runId);
      entry.ended = true;
      if (upstreamExpiry)
        entry.upstreamExpiry = Math.max(entry.upstreamExpiry ?? 0, upstreamExpiry);
      entry.tokens.clear();
      store.set(runId, entry);
      return known;
    },
    revokeLease(runId, leaseId) {
      if (!validLeaseId(leaseId)) throw new TypeError("invalid lease id");
      const entry = read(runId);
      const lease = entry.leases.find(({ id }) => id === leaseId);
      if (lease) lease.revoked = true;
      else entry.leases.push({ id: leaseId, revoked: true, cap: 0, expiresAt: 0, tokenIds: [] });
      store.set(runId, entry);
    },
    leasesForToken(jti) {
      const matches = [];
      for (const [runId, entry] of store.entries()) {
        for (const lease of entry.leases)
          if (lease.tokenIds.includes(jti)) matches.push({ runId, leaseId: lease.id });
      }
      return matches;
    },
    leaseDeadline(runId, id) {
      return store.get(runId)?.leases.find((lease) => lease.id === id)?.expiresAt ?? 0;
    },
    renewLease(runId, id, expiresAt, now) {
      if (!Number.isSafeInteger(expiresAt)) throw new TypeError("invalid lease deadline");
      const entry = read(runId);
      if (entry.ended) return { status: "ended" };
      const lease = entry.leases.find((item) => item.id === id);
      if (!lease) return { status: "no_token" };
      if (lease.revoked || now >= lease.expiresAt || expiresAt <= now) return { status: "ended" };
      lease.expiresAt = Math.min(lease.cap, Math.max(lease.expiresAt, expiresAt));
      store.set(runId, entry);
      return { status: "renewed", expiresAt: lease.expiresAt };
    },
    leaseIds(runId) {
      return store.get(runId)?.leases.map(({ id }) => id) ?? [];
    },
    status(runId, jti, leaseId, exp) {
      const entry = store.get(runId);
      if (entry === undefined) return "unknown";
      if (entry.ended) return "ended";
      if (entry.leases.some((lease) => lease.id === leaseId && lease.revoked)) return "ended";
      const token = entry.tokens.get(jti);
      return token && token.leaseId === leaseId && (exp === undefined || token.exp === exp)
        ? "active"
        : "jti_mismatch";
    },
  };
}

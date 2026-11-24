/**
 * Which runs are alive. A run token's signature and expiry say the coordinator
 * minted it; only this registry says the run is still going. The broker
 * refuses any run it was not told about, so the default is deny.
 */
export type RunStatus =
  /** Registered, not ended, and the token's `jti` is one the coordinator issued. */
  | "active"
  /** Never registered. A validly signed token is not enough. */
  | "unknown"
  /** The run ended. Its tokens are dead whatever their `exp` says. */
  | "ended"
  /** The run is alive, but this token is not one of its registered tokens. */
  | "jti_mismatch";

export interface RunRegistration {
  readonly runId: string;
  readonly jti: string;
  /** Epoch seconds: when the registered token expires. */
  readonly exp: number;
}

export interface RunRegistry {
  /**
   * Records a live run token. Registering a second `jti` for a live run is how
   * a long run's token is re-minted. A run that ended can never come back.
   */
  register(run: RunRegistration): "registered" | "ended";
  /** Ends a run. Idempotent. Returns false when the run was never known. */
  end(runId: string): boolean;
  status(runId: string, jti: string): RunStatus;
}

interface RunEntry {
  ended: boolean;
  readonly tokens: Map<string, number>;
}

/**
 * In-memory registry for the spike and for tests. The real one is a projection
 * of run events in the coordinator's event store (plan §5.2); ended runs must
 * survive a broker restart there, which this one does not.
 */
export function createRunRegistry(): RunRegistry {
  const runs = new Map<string, RunEntry>();
  return {
    register({ runId, jti, exp }) {
      const entry = runs.get(runId);
      if (entry === undefined) {
        runs.set(runId, { ended: false, tokens: new Map([[jti, exp]]) });
        return "registered";
      }
      if (entry.ended) return "ended";
      entry.tokens.set(jti, exp);
      return "registered";
    },
    end(runId) {
      const entry = runs.get(runId);
      if (entry === undefined) {
        // Remember it anyway: an end that races ahead of its start must still win.
        runs.set(runId, { ended: true, tokens: new Map() });
        return false;
      }
      entry.ended = true;
      entry.tokens.clear();
      return true;
    },
    status(runId, jti) {
      const entry = runs.get(runId);
      if (entry === undefined) return "unknown";
      if (entry.ended) return "ended";
      return entry.tokens.has(jti) ? "active" : "jti_mismatch";
    },
  };
}

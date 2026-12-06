export { guardedBody } from "./body.ts";

type Selection = Readonly<{ runId: string; providerId: string; modelId: string }>;
/**
 * Per-model withdrawal generation binding (ADR-0027 M1). Reuses P4-01's monotonic
 * `GenerationSwitch` / `advanceGeneration` semantics with distinct field names so
 * per-model withdrawal counters cannot be confused with P4 autonomy switch generations.
 */
export type ModelBinding = Selection &
  Readonly<{ modelScopeSwitchGen: number; modelGlobalSwitchGen: number }>;
type Ports = {
  /** Invoke accept only with the coordinator's current run/model binding, under its writer
   * lock. The callback starts a bounded local handoff; never hold the lock for the stream. */
  withBinding: (
    selection: Selection,
    accept: (current: ModelBinding) => void,
    signal: AbortSignal,
  ) => Promise<void>;
  revokeTokens: (runId: string) => void | Promise<void>;
  revokeGrants: (runId: string) => void | Promise<void>;
  terminateWorker: (runId: string) => void | Promise<void>;
  heartbeatMs: number;
  now?: () => number;
};

function matches(a: ModelBinding, b: ModelBinding) {
  return (
    a.runId === b.runId &&
    a.providerId === b.providerId &&
    a.modelId === b.modelId &&
    a.modelScopeSwitchGen === b.modelScopeSwitchGen &&
    a.modelGlobalSwitchGen === b.modelGlobalSwitchGen
  );
}

/** Bind each registry token to its server-side mint record. Pass the actual request's resolved
 * provider/model to open, including on retries. A stream remains registered until close. */
export function createWithdrawalProxy(ports: Ports) {
  if (
    !Number.isSafeInteger(ports.heartbeatMs) ||
    ports.heartbeatMs < 1 ||
    ports.heartbeatMs > 2147483647
  )
    throw RangeError("invalid authority heartbeat bound");
  const now = ports.now ?? (() => performance.now());
  let expires = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const streams = new Map<AbortController, string>();
  function disconnect() {
    expires = -Infinity;
    clearTimeout(timer);
    for (const c of streams.keys()) c.abort();
    streams.clear();
  }
  function heartbeat() {
    if (now() >= expires) disconnect();
    expires = now() + ports.heartbeatMs;
    clearTimeout(timer);
    timer = setTimeout(disconnect, ports.heartbeatMs);
    timer.unref?.();
  }
  function session(runId: string) {
    const controller = new AbortController();
    streams.set(controller, runId);
    function close() {
      streams.delete(controller);
      controller.abort();
    }
    async function guarded<T>(
      selection: Selection,
      expected: ModelBinding | undefined,
      handoff: (binding: ModelBinding, signal: AbortSignal) => T,
    ) {
      const signal = controller.signal;
      function check() {
        if (signal.aborted || !(now() < expires)) throw Error("withdrawal authority unavailable");
      }
      let rejectStopped!: (reason?: unknown) => void;
      const stoppedPromise = new Promise<never>((_resolve, reject) => {
        rejectStopped = reject;
      });
      const onAbort = () => rejectStopped(Error("withdrawal authority unavailable"));
      async function accept() {
        check();
        let result: Promise<Awaited<T>> | undefined;
        await ports.withBinding(
          selection,
          (current) => {
            check();
            if (
              result ||
              current.runId !== runId ||
              current.providerId !== selection.providerId ||
              !current.modelId ||
              !Number.isSafeInteger(current.modelScopeSwitchGen) ||
              current.modelScopeSwitchGen < 0 ||
              !Number.isSafeInteger(current.modelGlobalSwitchGen) ||
              current.modelGlobalSwitchGen < 0 ||
              (expected && !matches(current, expected))
            )
              throw Error("model binding revoked");
            result = Promise.resolve(handoff(Object.freeze({ ...current }), signal));
            // A fetch can reject while the writer is still releasing its transaction.
            void result.catch(() => {});
          },
          signal,
        );
        if (!result) throw Error("model binding revoked");
        const value = await result;
        check();
        return value;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        return await Promise.race([stoppedPromise, accept()]);
      } catch (error) {
        close();
        throw error;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    }
    return { guarded, close, release: () => streams.delete(controller), signal: controller.signal };
  }
  return {
    heartbeat,
    disconnect,
    async mint<T>(
      selection: Selection,
      issue: (binding: ModelBinding, signal: AbortSignal) => Promise<T>,
    ) {
      const s = session(selection.runId);
      try {
        return await s.guarded(Object.freeze({ ...selection }), undefined, issue);
      } finally {
        s.release();
      }
    },
    open(grant: ModelBinding, requested: Selection) {
      const pinned = Object.freeze({ ...grant });
      const selection = Object.freeze({ ...requested });
      const s = session(pinned.runId);
      return {
        signal: s.signal,
        close: s.close,
        /** Call for every fetch handoff and every downstream enqueue, after reading the chunk. */
        use: <T>(send: (signal: AbortSignal, canonical: ModelBinding) => T) =>
          s.guarded(selection, pinned, (binding, signal) => send(signal, binding)),
      };
    },
    /** Invoke at committed withdrawal notification and replay for each unacknowledged run.
     * Abort local fetches/relay streams before awaiting any remote cleanup. Hooks are idempotent. */
    async revoke(runId: string) {
      for (const [c, id] of streams) {
        if (id === runId) {
          streams.delete(c);
          c.abort();
        }
      }
      const results = await Promise.allSettled(
        [ports.revokeTokens, ports.revokeGrants, ports.terminateWorker].map(async (hook) =>
          hook(runId),
        ),
      );
      if (results.some((r) => r.status === "rejected")) throw Error("withdrawal cleanup pending");
    },
  };
}

/**
 * One verification of a run at a time (R1 finding VER-07). A verification reads the run's
 * events, decides the next facts and appends them; two at once would read the same state and
 * both claim the next stage attempt. The lock is per log and run id, and module-wide, so two
 * verifiers built over the same log in one process also take turns. A waiting call then sees
 * what the first one recorded and reuses its result instead of repeating it.
 *
 * Processes that share a store (`factory up` and a `factory gate run` on the same state
 * directory) are not serialized by this; their pass ids still differ (see `passIdFor`).
 */
const held = new WeakMap<object, Map<string, Promise<void>>>();

export async function withRunLock<T>(
  log: object,
  runId: string,
  work: () => Promise<T>,
): Promise<T> {
  let runs = held.get(log);
  if (!runs) {
    runs = new Map();
    held.set(log, runs);
  }
  const before = runs.get(runId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = before.then(() => mine);
  runs.set(runId, tail);
  await before;
  try {
    return await work();
  } finally {
    release();
    if (runs.get(runId) === tail) runs.delete(runId);
  }
}

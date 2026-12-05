import { setTimeout as delay } from "node:timers/promises";

export interface PollOptions {
  intervalMs: number;
  requestBudgetMs: number;
  /** One authenticated, non-long-polling worker claim. Honor cancellation and
   * reuse the worker's claim ID across ambiguous replies. */
  claimOverHttps(signal: AbortSignal): Promise<void>;
  onError(error: unknown): void;
}

export interface PollClock {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}
const clock: PollClock = {
  now: () => performance.now(),
  sleep: (ms, signal) => delay(ms, undefined, { signal }),
};

/** Run independently of broker pulls. A healthy worker starts one claim each
 * interval, including while disconnected or when a wake-up was silently lost. */
export async function pollWorker(
  options: PollOptions,
  stop: AbortSignal,
  timer: PollClock = clock,
) {
  const { intervalMs, requestBudgetMs } = options;
  if (
    ![intervalMs, requestBudgetMs].every(
      (n) => Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647,
    ) ||
    requestBudgetMs > intervalMs
  )
    throw new RangeError("Request budget must fit within the polling interval");
  while (!stop.aborted) {
    const next = timer.now() + intervalMs;
    const signal = AbortSignal.any([stop, AbortSignal.timeout(requestBudgetMs)]);
    try {
      await options.claimOverHttps(signal);
    } catch (error) {
      if (!stop.aborted) options.onError(error);
    }
    if (!stop.aborted) {
      try {
        await timer.sleep(Math.max(0, next - timer.now()), stop);
      } catch (error) {
        if (!stop.aborted) throw error;
      }
    }
  }
}

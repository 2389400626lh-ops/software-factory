/** Bound waits even when the dependency ignores cancellation. Observe late rejections too. */
export async function within<T>(
  ms: number,
  work: () => Promise<T>,
  onTimeout: () => Error,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(onTimeout()), Math.min(ms, 2_147_483_647));
      if (signal) {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    return await Promise.race([
      deadline,
      Promise.resolve().then(() => {
        signal?.throwIfAborted();
        return work();
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** What a step of the attempt reports when it can't go on. */
export type StageError = {
  code: string;
  message: string;
  /** Infrastructure trouble worth another attempt (sandbox, proxy, harness crash). */
  retryable: boolean;
};

export type Step<T> = { ok: true; value: T } | { ok: false; error: StageError };

export function ok<T>(value: T): { ok: true; value: T } {
  return { ok: true, value };
}

export function fail(
  code: string,
  message: string,
  retryable: boolean,
): { ok: false; error: StageError } {
  return { ok: false, error: { code, message, retryable } };
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

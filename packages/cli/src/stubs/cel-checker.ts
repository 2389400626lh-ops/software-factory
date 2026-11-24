import type { CelChecker, CelCheckRequest, CelCheckResult } from "../seams.ts";

/**
 * Placeholder until P0-10's typed wrapper merges. It accepts any non-empty string and says
 * plainly that it did not type-check it.
 */
export const stubCelChecker: CelChecker = {
  name: "stub",
  stub: true,
  check(request: CelCheckRequest): CelCheckResult {
    if (typeof request.expression !== "string" || request.expression.trim().length === 0) {
      return { ok: false, message: "expression must be a non-empty string" };
    }
    return { ok: true, typeChecked: false };
  },
};

import { checkExpression } from "@agentrail/cel";
import type { CelChecker } from "../seams.ts";

/** P0-10's cel-go (Wasm) checker: real type checking with positioned errors. See ADR-0008. */
export const celGoChecker: CelChecker = {
  name: "cel-go Wasm",
  stub: false,
  check(request) {
    // cel-go's parser message for an empty expression is noise; say what's wrong instead.
    if (request.expression.trim() === "") {
      return { ok: false, message: "expression must be a non-empty string", offset: 0 };
    }
    return checkExpression(request);
  },
};

import type { Seams } from "./seams.ts";
import { stubCelChecker } from "./stubs/cel-checker.ts";
import { stubSchemaValidator } from "./stubs/schema-validator.ts";

/**
 * The one place the real implementations get wired in. See README, "Switching to the real
 * implementations".
 */
export function defaultSeams(): Seams {
  return { schemas: stubSchemaValidator, cel: stubCelChecker };
}

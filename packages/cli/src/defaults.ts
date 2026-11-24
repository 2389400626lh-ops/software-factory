import { celGoChecker } from "./real/cel-checker.ts";
import { contractsSchemaValidator } from "./real/schema-validator.ts";
import type { Seams } from "./seams.ts";

/**
 * The real implementations: P0-01's v1beta1 schemas and P0-10's cel-go checker. The stubs in
 * `src/stubs/` are kept only for tests.
 */
export function defaultSeams(): Seams {
  return { schemas: contractsSchemaValidator, cel: celGoChecker };
}

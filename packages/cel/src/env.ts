export type CelScalar = "bool" | "string" | "int" | "double";
export type CelDeclaration =
  | CelScalar
  | "dyn"
  | readonly [CelDeclaration]
  | readonly ["map", CelDeclaration]
  | readonly ["record", CelVariables, CelDeclaration]
  | CelVariables;
export interface CelVariables {
  readonly [name: string]: CelDeclaration;
}

export interface CelEnvironment {
  /** Omit to use the factory declarations. Supply a map to choose the exact scope. */
  readonly variables?: CelVariables;
  /** Conditions default to bool. Templates can opt into another type or any. */
  readonly expect?: CelScalar | "any";
}

/**
 * Variables the factory computes itself, so no schema describes them. Everything else in scope
 * at a site comes from the definition being checked: see `declare.ts` and the README.
 */
export const builtinVariables = {
  /** The change under review: the diff of the run's pull request or patch. */
  change: { paths: ["string"], lines_changed: "int", files_changed: "int" },
  /** The result of the workflow's `risk.classify`. */
  risk: { tier: "string" },
  /** The run. `in_change_window` is true while the repo's change window is open. */
  run: { id: "string", status: "string", reason: "string", in_change_window: "bool" },
  /**
   * A `loop` stage's progress, read through the loop's id (`search.generation`) by its `until`
   * and the stages in its body. `loop` itself is a reserved word in CEL.
   */
  loop: { iteration: "int", generation: "int", generations_without_gain: "int" },
  /** An inbound intake or `wait` event. Its payload is source-specific and not declared yet. */
  event: { type: "string", source: "string" },
  /** The person being checked by an approval policy's `approvers.policy`. */
  approver: { id: "string", teams: ["string"], roles: ["string"] },
} as const satisfies CelVariables;

/**
 * What a gate's `pass_when` reads, by gate kind. Gate kinds missing here (and pack gates) see
 * only the run-level variables.
 */
export const gateResultVariables: { readonly [kind: string]: CelVariables } = {
  "builtin.bench_compare": {
    ci95: { lower: "double", upper: "double", half_width: "double" },
  },
  llm_judge: {
    verdict: "string",
    confidence: "double",
    findings: [{ severity: "string", message: "string", path: "string" }],
  },
  policy: {},
};

// The declarations `compile` uses when it is given no environment. The CLI builds a precise
// environment for each expression instead (packages/cli/src/checks/cel-scope.ts).
export const factoryVariables = {
  work: {
    id: "string",
    source: "string",
    requester: "string",
    domain: "string",
    class: "string",
    risk: "string",
    repo: "string",
    labels: ["string"],
    params: ["map", "dyn"],
  },
  change: { paths: ["string"], lines_changed: "int" },
  risk: { tier: "string" },
  run: { id: "string", status: "string", reason: "string" },
  params: { min_effect: "double" },
  ci95: { lower: "double", upper: "double", half_width: "double" },
} as const satisfies CelVariables;

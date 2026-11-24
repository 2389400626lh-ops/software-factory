export type CelScalar = "bool" | "string" | "int" | "double";
export type CelDeclaration = CelScalar | readonly [CelDeclaration] | CelVariables;
export interface CelVariables {
  readonly [name: string]: CelDeclaration;
}

export interface CelEnvironment {
  /** Omit to use the factory declarations. Supply a map to choose the exact scope. */
  readonly variables?: CelVariables;
  /** Conditions default to bool. Templates can opt into another type or any. */
  readonly expect?: CelScalar | "any";
}

// Phase 0 declarations from the architecture plan. Generate the common fields
// from the versioned contracts once P0-01 lands. Config-declared parameter and
// gate fields will come from the schemas applicable at the expression's site.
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
  },
  change: { paths: ["string"], lines_changed: "int" },
  risk: { tier: "string" },
  run: { id: "string", status: "string", reason: "string" },
  params: { min_effect: "double" },
  ci95: { lower: "double", upper: "double", half_width: "double" },
} as const satisfies CelVariables;

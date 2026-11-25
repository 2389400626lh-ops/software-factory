/**
 * The factory configuration a verification runs under, as plain data.
 *
 * It is always read from the pull request's **base** revision, never its head: a PR must not be
 * able to weaken or remove the gates it is judged by. A PR that edits `.factory/` is verified with
 * the base's gates, and `builtin.protected_paths` flags the edit.
 *
 * Parsing `.factory/` (schemas, `extends:` chains, CEL) is `factory validate`'s job, so this
 * package doesn't parse YAML: callers inject a `ConfigLoader`. `factory gate run` builds one from
 * `baseConfigLoader` (src/git-tree.ts) and validate's own loading functions.
 */
import type { FactorySpec, GateSpec, RunnerSpec } from "@agentrail/contracts";
import type { Change } from "@agentrail/gates";

/** One workflow template, with everything it `extends:` already applied. */
export type LoadedWorkflow = {
  name: string;
  version: number;
  /** The effective (merged) `spec`. */
  spec: Record<string, unknown>;
  /** False when a base template could not be found, so `spec` may be missing parts. */
  complete: boolean;
};

export type FactoryConfig = {
  /** `.factory/factory.yaml`'s `spec`. */
  factory: FactorySpec;
  workflows: LoadedWorkflow[];
  /** `.factory/gates/*.yaml`, by `metadata.name`. */
  gates: Record<string, GateSpec>;
  /** `.factory/runners/*.yaml`, by `metadata.name`. */
  runners: Record<string, RunnerSpec>;
};

export type LoadConfigResult =
  /** `config` is undefined when the base revision has no `.factory/` directory. */
  { ok: true; config: FactoryConfig | undefined; detail?: string } | { ok: false; error: string };

/** Loads the configuration at `change.base.sha`. Must never read the head revision. */
export type ConfigLoader = (change: Change, signal: AbortSignal) => Promise<LoadConfigResult>;

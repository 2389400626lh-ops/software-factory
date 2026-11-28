/**
 * `factory validate --team-policy <file|->` (ADR-0019 §5, P2-40a): the repository checked
 * against a team policy, offline. The policy comes from a file only (YAML or JSON; `-` is
 * standard input), either a `TeamPolicy` document or what `factory team policy show --json`
 * prints (`{ version, digest, policy }`), so a developer checks against the live policy with
 * `factory team policy show --json | factory validate --team-policy -`.
 *
 * The workflows are compiled under the policy with the engine's own `compileFactory`, as the
 * coordinator compiles them, so validate and compile agree by construction (condition 2): every
 * value compile raises to a floor is an error `team_policy_floor` at the value's place, and every
 * place compile refuses is an error with compile's code (`team_policy_required_gate`,
 * `team_policy_approval_before`, `team_policy_min_count`, `team_policy_not_allowed`).
 */
import type { Sha256, TeamPolicy } from "@agentrail/contracts";
import { validate } from "@agentrail/contracts";
import { parseGlobs } from "@agentrail/gates";
import {
  type CompileError,
  digestOf,
  type FloorRaise,
  type LeftOutBuiltin,
  type TeamPolicyView,
} from "@agentrail/workflow";
import { parse as parseYaml } from "yaml";
import type { Problem } from "../problems.ts";
import { isRec } from "../util.ts";

/** What the report says about the policy it checked against: `null` without the flag. */
export type TeamPolicyReport = {
  /** The file it was read from, or `-` for standard input. */
  source: string;
  /** The coordinator's version, when the input was `show --json`'s answer; null for a document. */
  version: number | null;
  /** SHA-256 of the policy's canonical JSON, as runs pin it. Absent when there is none. */
  digest?: Sha256;
};

export type LoadedPolicy =
  | {
      ok: true;
      report: TeamPolicyReport;
      /** The view compile takes; undefined when the input holds no policy (version 0). */
      view?: TeamPolicyView;
      /** How messages name it. */
      label: string;
    }
  | { ok: false; report: TeamPolicyReport; problems: Problem[] };

const HINT =
  "The team policy sets floors a repository can't loosen: change the value to meet the floor, or ask an admin about the policy.";
const POLICY_HINT =
  "Fix the team policy file; `factory validate <file> --kind TeamPolicy` checks it on its own.";

const problem = (file: string, code: string, message: string, pointer?: string): Problem => ({
  severity: "error",
  code,
  message,
  file,
  line: null,
  column: null,
  ...(pointer === undefined || pointer === "" ? {} : { pointer }),
  hint: POLICY_HINT,
});

/**
 * Reads and checks the policy: the schema, one floor per gate kind (as `set_team_policy` refuses
 * a kind listed twice), and every `never_auto.paths` pattern with the matcher the decider uses
 * (P2-R1 M8: a pattern it can't parse would never apply). `show --json`'s answer is checked as
 * one: only version 0 has no policy (P2-R1 L3).
 */
export function loadTeamPolicy(source: string, text: string): LoadedPolicy {
  const file = source === "-" ? "<stdin>" : source;
  const report: TeamPolicyReport = { source, version: null };
  let data: unknown;
  try {
    data = parseYaml(text);
  } catch (error) {
    return {
      ok: false,
      report,
      problems: [
        problem(
          file,
          "team-policy-parse",
          `the team policy isn't YAML or JSON: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ],
    };
  }
  // `factory team policy show --json`'s answer: { version, digest?, policy? }. Only version 0
  // has no policy (P2-R1 L3): a positive version without one isn't an answer it gives.
  let version: number | null = null;
  let doc: unknown = data;
  if (isRec(data) && data.kind === undefined && typeof data.version === "number") {
    const shape = (pointer: string, message: string): LoadedPolicy => ({
      ok: false,
      report,
      problems: [problem(file, "team-policy-invalid", `the team policy: ${message}`, pointer)],
    });
    if (!Number.isSafeInteger(data.version) || data.version < 0)
      return shape(
        "/version",
        `version ${data.version} isn't a version: a whole number, 0 before the first policy`,
      );
    version = data.version;
    doc = data.policy;
    if (version === 0 && doc !== undefined)
      return shape(
        "/policy",
        "version 0 has no policy, and the export has one: it isn't what factory team policy show --json prints",
      );
    if (version > 0 && doc === undefined)
      return shape(
        "/policy",
        `version ${version} is set, and the export has no policy: it isn't what factory team policy show --json prints`,
      );
    if (version === 0)
      return {
        ok: true,
        report: { source, version },
        label: "the team policy",
      };
  }
  const checked = validate("TeamPolicy", doc);
  if (!checked.ok)
    return {
      ok: false,
      report: { ...report, version },
      problems: checked.errors.map((e) =>
        problem(
          file,
          "team-policy-invalid",
          `the team policy: ${e.pointer || "/"} ${e.message}`,
          `${version === null ? "" : "/policy"}${e.pointer}`,
        ),
      ),
    };
  const policy = checked.value as TeamPolicy;
  const kinds = new Map<string, number>();
  const twice: Problem[] = [];
  for (const [i, floor] of (policy.spec.floors?.gates ?? []).entries()) {
    const first = kinds.get(floor.kind);
    if (first !== undefined)
      twice.push(
        problem(
          file,
          "team-policy-invalid",
          `the team policy lists gate kind ${floor.kind} twice (floors.gates ${first} and ${i}); a kind has one floor`,
          `${version === null ? "" : "/policy"}/spec/floors/gates/${i}/kind`,
        ),
      );
    else kinds.set(floor.kind, i);
  }
  // Each never_auto pattern, with the matcher the decider applies it with (P2-R1 M8).
  const unmatchable: Problem[] = [];
  const paths = policy.spec.floors?.never_auto?.paths ?? [];
  const { invalid } = parseGlobs(paths);
  for (const bad of invalid)
    unmatchable.push(
      problem(
        file,
        "team-policy-invalid",
        `the team policy's never_auto path ${bad.pattern} can't be matched (${bad.error}); the coordinator would have a person approve every change it applies to`,
        `${version === null ? "" : "/policy"}/spec/floors/never_auto/paths/${paths.indexOf(bad.pattern)}`,
      ),
    );
  const digest = digestOf(policy);
  if (twice.length > 0 || unmatchable.length > 0)
    return {
      ok: false,
      report: { source, version, digest },
      problems: [...twice, ...unmatchable],
    };
  return {
    ok: true,
    report: { source, version, digest },
    // A document read from a file has no version of its own; any version above 0 applies it.
    view: { version: version ?? 1, digest, policy },
    label: version === null ? `the team policy in ${file}` : `team policy v${version}`,
  };
}

/** A raise as a problem, at the value compile raised. */
export function raiseError(raise: FloorRaise): CompileError & { code: "team_policy_floor" } {
  return { file: raise.file, path: raise.path, code: "team_policy_floor", message: raise.message };
}

/** Whether a compile error is one the team policy caused. */
export const isPolicyError = (e: { code: string }) => e.code.startsWith("team_policy_");

/** A policy problem keeps compile's own code and gets the policy's hint. */
export function asPolicyProblem(p: Problem, code: string): Problem {
  return { ...p, code, hint: HINT };
}

const LEFT_OUT_HINT =
  "Nothing in the repository can change a built-in: name a workflow of the repository's own in each work item and intake source, or ask an admin about the policy.";

/**
 * A built-in workflow the policy refuses, as a warning (P2-F82): the coordinator leaves it out of
 * the compile rather than failing it, and refuses what names it. One warning per built-in, on
 * its `builtin:` file, naming the policy's rules.
 */
export function leftOutProblem(left: LeftOutBuiltin): Problem {
  return {
    severity: "warning",
    code: "team-policy-builtin-left-out",
    message: left.message,
    file: left.file,
    line: null,
    column: null,
    hint: LEFT_OUT_HINT,
  };
}

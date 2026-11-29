import {
  type DirectoryAuthentication,
  type TeamPolicyPut,
  type TeamPolicyRefusal,
  type TeamPolicyResponse,
  type TeamPolicySetEvent,
  validate,
} from "@agentrail/contracts";
import type { Domain } from "@agentrail/core";
import { parseGlobs } from "@agentrail/gates";
import { digestOf } from "@agentrail/workflow";
import type { DirectorySnapshot } from "./domain.ts";
import { directoryView } from "./view.ts";

export type { TeamPolicyView } from "@agentrail/workflow";

export type PolicyCommand = TeamPolicyPut & {
  kind: "set_team_policy";
  authenticatedBy: DirectoryAuthentication;
};

export class PolicyError extends Error {
  readonly code: TeamPolicyRefusal["code"] | "role_required";
  readonly current?: TeamPolicyResponse;
  readonly problems?: TeamPolicyRefusal["problems"];
  constructor(
    code: PolicyError["code"],
    detail: Pick<TeamPolicyRefusal, "current" | "problems"> = {},
  ) {
    super(code);
    this.code = code;
    Object.assign(this, detail);
  }
}

/** Shared by writes and read-only previews. */
export function validatePolicyPut(put: TeamPolicyPut, current: TeamPolicyResponse): string {
  if (put.expect !== current.version) throw new PolicyError("stale_policy", { current });
  const parsed = validate("TeamPolicy", put.policy);
  if (!parsed.ok)
    throw new PolicyError("invalid_policy", {
      problems: parsed.errors.map(({ pointer, message }) => ({ pointer, message })),
    });
  const seen = new Set<string>();
  const gates = parsed.value.spec.floors?.gates ?? [];
  for (const [i, gate] of gates.entries()) {
    if (seen.has(gate.kind))
      throw new PolicyError("invalid_policy", {
        problems: [
          { pointer: `/spec/floors/gates/${i}/kind`, message: "gate kind already listed" },
        ],
      });
    seen.add(gate.kind);
  }
  // Each never_auto pattern with the matcher the decider applies it with (P2-R1 M8): one it
  // can't parse would send every change to a person, so it is refused here instead.
  const paths = parsed.value.spec.floors?.never_auto?.paths ?? [];
  const { invalid } = parseGlobs(paths);
  if (invalid.length > 0)
    throw new PolicyError("invalid_policy", {
      problems: invalid.map((bad) => ({
        pointer: `/spec/floors/never_auto/paths/${paths.indexOf(bad.pattern)}`,
        message: `can't be matched: ${bad.error}`,
      })),
    });
  if (
    put.reason !== undefined &&
    (typeof put.reason !== "string" || !put.reason.length || [...put.reason].length > 500)
  )
    throw new PolicyError("invalid_policy", {
      problems: [{ pointer: "/reason", message: "expected 1 to 500 characters" }],
    });
  return digestOf(put.policy);
}

export function policyDomain(): Domain<PolicyCommand, { teamPolicy: TeamPolicyResponse }> {
  return {
    projections: {
      teamPolicy: {
        initial: { version: 0 },
        reduce: (_, e) => {
          const {
            actor,
            occurredAt,
            payload: { version, digest, policy },
          } = e as TeamPolicySetEvent;
          return { version, digest, policy, setBy: actor, setAt: occurredAt };
        },
      },
    },
    accepts: (e) =>
      e.stream === "team_policy" && e.type === "team_policy.set" && validate("Event", e).ok,
    decide({ stream, actor, body }, views) {
      // composeDomains supplies the other domains' global rows in this transaction.
      const { directory } = views as typeof views & { directory?: DirectorySnapshot | null };
      if (
        stream !== "team_policy" ||
        body.kind !== "set_team_policy" ||
        actor.kind !== "user" ||
        !body.authenticatedBy ||
        !directory ||
        !directoryView(directory).canActAs(body.authenticatedBy, actor, "team_policy.manage")
      )
        throw new PolicyError("role_required");
      const current = views.teamPolicy;
      const digest = validatePolicyPut(body, current);
      if (current.digest === digest) return [];
      return [
        {
          type: "team_policy.set",
          typeVersion: 1,
          payload: {
            version: current.version + 1,
            policy: body.policy,
            digest,
            ...(current.digest && { previousDigest: current.digest }),
            ...(body.reason && { reason: body.reason }),
          },
        },
      ];
    },
  };
}

/**
 * Team policy test fixtures (ADR-0019, P2-40a). `fakePolicyDomain` stands in for P2-47's policy
 * domain in @agentrail/directory: it takes `set` commands on the `team_policy` stream and records
 * `team_policy.set` as the schema has it, with the version and digest; its global projection
 * `team_policy` is the `TeamPolicyView` the engine reads (`policyOption`). It checks nothing
 * else (no `expect`, no role): those are P2-47's.
 */
import type { TeamPolicy, TeamPolicySpec } from "@agentrail/contracts";
import { validate } from "@agentrail/contracts";
import type { Domain, Json } from "@agentrail/core";
import { digestOf, type TeamPolicyView, type WorkflowEngineOptions } from "../src/index.ts";

/** A team policy as the coordinator would hold it at `version`. */
export const policyView = (spec: TeamPolicySpec, version = 4): TeamPolicyView => {
  const policy = document(spec);
  return { version, digest: digestOf(policy), policy };
};

export const document = (spec: TeamPolicySpec): TeamPolicy => ({
  apiVersion: "factory/v1beta1",
  kind: "TeamPolicy",
  spec,
});

export function fakePolicyDomain(): Domain<Json, { team_policy: Json }> {
  return {
    projections: {
      team_policy: {
        appliesTo: (e) => e.type === "team_policy.set",
        initial: { version: 0 },
        reduce: (_state, e) => {
          const p = e.payload as { version: number; digest: string; policy: TeamPolicy };
          return { version: p.version, digest: p.digest, policy: p.policy } as unknown as Json;
        },
      },
    },
    decide(command, views) {
      const body = command.body as { type?: string; policy?: TeamPolicy };
      if (body.type !== "set" || body.policy === undefined) return [];
      const now = views.team_policy as unknown as TeamPolicyView;
      return [
        {
          type: "team_policy.set",
          typeVersion: 1,
          payload: {
            version: now.version + 1,
            digest: digestOf(body.policy),
            policy: body.policy,
            ...(now.digest === undefined ? {} : { previousDigest: now.digest }),
          } as unknown as Json,
        },
      ];
    },
    accepts: (e) => validate("Event", e).ok,
  };
}

/** The engine options that compose the fake domain and read its view. */
export const policyOption = (): Pick<WorkflowEngineOptions, "teamPolicy" | "domains"> => ({
  domains: [{ prefix: "team_policy", domain: fakePolicyDomain() }],
  teamPolicy: { view: (views) => views.team_policy as TeamPolicyView | undefined },
});

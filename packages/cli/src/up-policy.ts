import type { TeamPolicyResponse } from "@agentrail/contracts";
import type { Command, Handled, Views } from "@agentrail/core";
import type { PolicyService } from "@agentrail/server";
import { type PolicyCommand, policyDomain } from "../../directory/src/policy.ts";
import { digestOf } from "../../workflow/src/canonical.ts";

export function wirePolicy() {
  return {
    domains: [{ prefix: "team_policy", domain: policyDomain() }],
    attach(core: {
      projections(stream: string): Promise<Views>;
      handle(cmd: Command<PolicyCommand>): Promise<Handled>;
    }): PolicyService {
      async function read() {
        const head = (await core.projections("team_policy")).teamPolicy as
          | TeamPolicyResponse
          | undefined;
        if (!head) throw Error("team policy projection is missing");
        return head;
      }
      return {
        read,
        async set(put, actor, proof) {
          const result = await core.handle({
            key: `team-policy:${crypto.randomUUID()}`,
            stream: "team_policy",
            actor,
            body: { ...put, kind: "set_team_policy", authenticatedBy: proof },
          });
          if (!result.ok) throw Error(`policy write refused (${result.error})`);
          const version = put.expect + result.ids.length;
          const head = await read();
          // If another admin has already advanced the head, answer the version this write acknowledged.
          return head.version === version
            ? head
            : { version, policy: put.policy, digest: digestOf(put.policy) };
        },
      };
    },
  };
}

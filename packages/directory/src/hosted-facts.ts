import Ajv from "ajv";
import {
  type ForgeGroup,
  type HostedIdentity,
  type SsoIdentity,
  stableSubject,
} from "./identity.ts";
import { type OrgFact, validateHierarchy } from "./org.ts";
import type { HostedBindingFact, MergeFact } from "./sso.ts";

const text = { type: "string", minLength: 1 },
  time = { type: "integer", minimum: 0 };
const str = (...values: string[]) => ({ enum: values });
const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const array = (items: unknown) => ({ type: "array", items });
const uid = {
  type: "string",
  pattern: "^(?=[a-z0-9._-]*[._])[a-z0-9]+(?:[._-][a-z0-9]+)*$",
  maxLength: 63,
};
const identity = {
  oneOf: [
    obj({ kind: str("gitlab"), origin: text, userId: text, login: text }, [
      "kind",
      "origin",
      "userId",
    ]),
    obj({ kind: str("bitbucket"), accountUuid: text, login: text }, ["kind", "accountUuid"]),
    obj({ kind: str("oidc"), issuer: text, connectionId: text, sub: text }),
    obj({
      kind: str("saml"),
      issuer: text,
      connectionId: text,
      spEntityId: text,
      subject: {
        oneOf: [
          obj({ kind: str("attribute"), name: text, value: text }),
          obj({ kind: str("nameId"), format: str("persistent"), value: text }),
        ],
      },
    }),
  ],
};
const grant = {
  userId: uid,
  role: str("viewer", "requester", "approver", "maintainer", "admin", "org_admin", "team_admin"),
  scope: obj({ kind: str("org", "team", "project"), id: text }),
};
const ajv = new Ajv();
const bind = ajv.compile(obj({ id: uid, identity, provedBy: str("oidc", "saml", "admin") }));
const merge = ajv.compile(obj({ from: uid, into: uid, identity }));
const org = ajv.compile(
  obj({
    tenantId: text,
    orgId: text,
    teamId: text,
    revision: { type: "integer", minimum: 1 },
    journalRef: { type: "string", pattern: "^[a-f0-9]{64}$" },
    projects: array(text),
    grants: array({
      oneOf: [
        obj({ ...grant, source: str("admin") }),
        obj({
          ...grant,
          source: str("sso"),
          subject: text,
          connectionId: text,
          checkedAt: time,
          expiresAt: time,
        }),
      ],
    }),
  }),
);
const group = ajv.compile(
  obj({
    forge: {
      oneOf: [
        obj({ kind: str("gitlab"), origin: text }),
        obj({ kind: str("bitbucket", "github") }),
      ],
    },
    handle: text,
    groupId: text,
    repositoryIds: array(text),
  }),
);
export type HostedFact =
  | {
      type: "directory.sso_provisioned";
      typeVersion: 1;
      payload: {
        id: string;
        grant?: { checkedAt: number; expiresAt: number };
        identity: SsoIdentity & { connectionId: string };
      };
    }
  | { type: "directory.forge_group_set"; typeVersion: 1; payload: ForgeGroup }
  | HostedBindingFact
  | MergeFact
  | OrgFact
  | {
      type: "directory.identity_unbound";
      typeVersion: 1;
      payload: { id: string; identity: HostedIdentity };
    };
const provisioned = ajv.compile(
  obj({ id: uid, identity, grant: obj({ checkedAt: time, expiresAt: time }) }, ["id", "identity"]),
);
const unbind = ajv.compile(obj({ id: uid, identity }));
export function validHostedFact(e: {
  type: string;
  typeVersion: number;
  payload: unknown;
}): e is HostedFact {
  if (e.typeVersion !== 1) return false;
  switch (e.type) {
    case "directory.sso_provisioned": {
      if (!provisioned(e.payload)) return false;
      const { identity } = e.payload as { identity: HostedIdentity };
      return (identity.kind === "oidc" || identity.kind === "saml") && stableSubject(identity);
    }
    case "directory.forge_group_set":
      return group(e.payload);
    case "directory.identity_bound":
      return bind(e.payload) && stableSubject((e.payload as HostedBindingFact["payload"]).identity);
    case "directory.identity_unbound":
      return (
        unbind(e.payload) && stableSubject((e.payload as { identity: HostedIdentity }).identity)
      );
    case "directory.users_merged":
      return merge(e.payload) && stableSubject((e.payload as MergeFact["payload"]).identity);
    case "directory.org_materialized": {
      if (!org(e.payload)) return false;
      const p = e.payload as OrgFact["payload"];
      try {
        validateHierarchy({ ...p, teams: [{ id: p.teamId, projects: p.projects }] });
        return true;
      } catch {
        return false;
      }
    }
    default:
      return false;
  }
}

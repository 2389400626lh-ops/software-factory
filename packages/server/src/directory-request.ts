import { validateRef } from "@agentrail/contracts";
import type { TeamCommand } from "../../directory/src/index.ts";
import { isRecord } from "./requests.ts";

/** The wire command contains only the public fields. Validate reusable values against the
 * directory's schemas before attaching the proof supplied by the listener. */
export function directoryCommand(body: unknown): TeamCommand | undefined {
  if (!isRecord(body) || typeof body.kind !== "string") return;
  const { kind, ...fields } = body;
  const keys = (...allowed: string[]) => Object.keys(fields).every((k) => allowed.includes(k));
  const valid = (def: string, v: unknown) => validateRef(`user.schema.json#/$defs/${def}`, v).ok;
  const userId = valid("UserId", fields.id);
  const name = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 200;
  let ok: boolean;
  switch (kind) {
    case "initialize":
      ok =
        keys("id", "github", "displayName") &&
        userId &&
        valid("GithubIdentity", fields.github) &&
        isRecord(fields.github) &&
        Number.isSafeInteger(fields.github.id) &&
        (fields.displayName === undefined || name(fields.displayName));
      break;
    case "add_user":
      ok =
        keys("user") &&
        isRecord(fields.user) &&
        !Object.hasOwn(fields.user, "status") &&
        validateRef("user.schema.json", { identities: [], ...fields.user, status: "active" }).ok;
      break;
    case "update_user":
      ok = keys("id", "displayName") && userId && name(fields.displayName);
      break;
    case "set_roles":
      ok =
        keys("id", "roles") &&
        userId &&
        validateRef("user.schema.json#/properties/roles", fields.roles).ok;
      break;
    case "bind_identity":
    case "unbind_identity":
      ok = keys("id", "identity") && userId && valid("Identity", fields.identity);
      break;
    case "deactivate_user":
      ok =
        keys("id", "reason") &&
        userId &&
        typeof fields.reason === "string" &&
        fields.reason.trim().length > 0;
      break;
    case "reactivate_user":
      ok = keys("id") && userId;
      break;
    case "put_group":
      ok = keys("group") && valid("Group", fields.group);
      break;
    case "remove_group":
      ok = keys("id") && validateRef("user.schema.json#/$defs/Group/properties/id", fields.id).ok;
      break;
    case "set_default_role":
      ok = keys("role") && (fields.role === null || fields.role === "viewer");
      break;
    default:
      return;
  }
  if (ok) return body as TeamCommand;
}

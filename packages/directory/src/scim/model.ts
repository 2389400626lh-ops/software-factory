import type { FactoryEvent } from "@agentrail/contracts";

export type ScimScope = { tenantId: string; connectionId: string };
export type Collection = "Users" | "Groups";
export const core = "urn:ietf:params:scim:schemas:core:2.0:";
export const message = "urn:ietf:params:scim:api:messages:2.0:";
export type Email = { value: string; type?: string; primary?: boolean; display?: string };
export type Attributes = {
  externalId?: string;
  userName?: string;
  displayName?: string;
  active?: boolean;
  emails?: Email[];
  members?: { value: string }[];
  name?: Record<string, string>;
};
export type ScimResource = Attributes & {
  schemas: string[];
  id: string;
  meta: {
    resourceType: "User" | "Group";
    version: string;
    location: string;
    created: string;
    lastModified: string;
  };
};
export type ScimEntry = {
  connectionId: string;
  resource: ScimResource;
  deleted: boolean;
  generation: number;
};
type Event = Extract<
  FactoryEvent,
  { type: "directory.scim_synced" | "directory.user_tombstoned" | "directory.revocation_bumped" }
>;
type AsFact<E extends Event> = E extends Event
  ? Pick<E, "type" | "typeVersion" | "payload">
  : never;
export type ScimFact = AsFact<Event>;
export type Revocation = Extract<ScimFact, { type: "directory.revocation_bumped" }>["payload"];
export type ScimSnapshot = { revision: number; entries: ScimEntry[] };
/** read returns a consistent tenant snapshot. commit atomically persists entries and
 * appends facts (including cleanup outbox intent), or returns false on a lost revision. */
export interface ScimStore {
  read(tenantId: string): ScimSnapshot;
  commit(
    tenantId: string,
    expectedRevision: number,
    changes: ScimEntry[],
    facts: ScimFact[],
  ): boolean;
}
export function memoryScimStore(): ScimStore & { factsFor(tenantId: string): ScimFact[] } {
  const journal = new Map<string, ScimFact[]>();
  const tenants = new Map<string, ScimSnapshot>();
  return {
    factsFor: (tenantId) => structuredClone(journal.get(tenantId) ?? []),
    read: (tenantId) => structuredClone(tenants.get(tenantId) ?? { revision: 0, entries: [] }),
    commit(tenantId, expected, changes, facts) {
      const prior = tenants.get(tenantId) ?? { revision: 0, entries: [] };
      if (expected !== prior.revision) return false;
      const entries = new Map(prior.entries.map((e) => [e.resource.id, e]));
      for (const e of structuredClone(changes)) entries.set(e.resource.id, e);
      journal.set(tenantId, [...(journal.get(tenantId) ?? []), ...structuredClone(facts)]);
      tenants.set(tenantId, { revision: expected + 1, entries: [...entries.values()] });
      return true;
    },
  };
}

export class ScimError extends Error {
  readonly status: number;
  readonly scimType: string | undefined;
  constructor(status: number, detail: string, scimType?: string) {
    super(detail);
    this.status = status;
    this.scimType = scimType;
  }
}
export function invalid(detail: string, type = "invalidValue"): never {
  throw new ScimError(400, detail, type);
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("Expected an object");
  return value as Record<string, unknown>;
}
export function string(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) invalid("Expected a non-empty string");
  return value;
}
export function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") invalid("Expected a boolean");
  return value;
}

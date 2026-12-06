import { canonical } from "@agentrail/core";
import type { CompiledFactory } from "@agentrail/workflow";

/** Preserve all compiled fields, including future ones, except derivable content
 * digests. Factor identical shared profiles out once so one budget edit appears
 * once. Conflicting team floors or multiple editable versions require manual review. */
export function effectiveMetaConfig(factory: CompiledFactory) {
  const profiles = new Map<string, unknown>();
  const workflows = new Map<string, unknown>();
  const policies = new Map<string, unknown>();
  for (const flow of factory.workflows) {
    const { configDigest: _, pin, definition, profiles: localProfiles, ...rest } = flow;
    const key = `${pin.name}@${pin.version}`;
    const { spec, ...header } = definition;
    const latest = factory.get(pin.name)?.configDigest === flow.configDigest;
    workflows.set(latest ? pin.name : key, spec);
    for (const [name, profile] of Object.entries(localProfiles)) {
      if (profiles.has(name) && canonical(profiles.get(name)) !== canonical(profile))
        throw Error("Conflicting effective profile definitions");
      profiles.set(name, profile);
    }
    policies.set(key, {
      ...rest,
      header,
      version: pin.version,
      name: pin.name,
      profileNames: Object.keys(localProfiles).sort(),
    });
  }
  if (!policies.size) throw Error("Empty compiled factory");
  return {
    profiles: Object.fromEntries(profiles),
    workflows: Object.fromEntries(workflows),
    policies: Object.fromEntries(policies),
    intake: factory.intake,
    leftOut: factory.leftOut ?? [],
  };
}

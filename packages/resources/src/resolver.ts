/**
 * `ResourceResolver` (architecture plan §5.7): a profile's pinned bundle and extra text skills,
 * from the mirror first and then one backend (the git catalog or ARR), checked the same way
 * whichever served them.
 *
 * **Fail closed.** Every digest is recomputed from the bytes:
 * - the backend's lock must record the profile's pin, and the bytes must match the lock;
 * - a mirror copy must match the key it is stored under;
 * - each skill must match its own pin, and the bundle's pin covers its skills' pins.
 *
 * A mismatch is `lock_mismatch`, never retried. Nothing is fetched anew to replace a copy that
 * failed its check, and no other version is tried: the run stops until a person looks.
 */
import { bundleDigest, type SkillPin, skillDigest } from "./digest.ts";
import type { MirrorEntry, MirrorKey, ResourceMirror } from "./mirror.ts";
import {
  asText,
  checkFiles,
  checkSkill,
  checkTextSkill,
  ID,
  isDigest,
  NAMESPACE,
  nameOf,
  namespaceOf,
  parseManifest,
  VERSION,
} from "./rules.ts";
import {
  err,
  type FetchedSkill,
  ok,
  type Provenance,
  type ResolvedBundle,
  type ResolvedSkill,
  type ResourceBackend,
  type ResourceError,
  type ResourceFile,
  type ResourceResolver,
  type Result,
} from "./types.ts";

export type ResolverOptions = {
  /** The git catalog or ARR. Without one, only the mirror resolves (offline). */
  backend?: ResourceBackend;
  mirror?: ResourceMirror;
  /** A verified copy the mirror couldn't store. The resolution still succeeds. */
  onMirrorError?: (key: MirrorKey, error: unknown) => void;
};

/** Extra candidates asked of a search, for those skipped (not text-only, a name taken). */
const SEARCH_SLACK = 10;

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

function unavailable(what: string, error: unknown): { ok: false; error: ResourceError } {
  return err("resource_unavailable", `${what}: ${messageOf(error)}`);
}

export function createResourceResolver(options: ResolverOptions): ResourceResolver {
  const { backend, mirror } = options;

  async function fromMirror(key: MirrorKey): Promise<Result<MirrorEntry | undefined>> {
    if (!mirror) return ok(undefined);
    try {
      return ok(await mirror.get(key));
    } catch (error) {
      return err(
        "lock_mismatch",
        `the mirror's copy of ${key.kind} ${key.id}@${key.version} (${key.digest}) can't be read (${messageOf(error)}); remove it`,
      );
    }
  }

  async function store(key: MirrorKey, entry: MirrorEntry): Promise<void> {
    if (!mirror) return;
    try {
      await mirror.put(key, entry);
    } catch (error) {
      options.onMirrorError?.(key, error);
    }
  }

  function resolvedSkill(
    id: string,
    version: string,
    digest: string,
    files: ResourceFile[],
    provenance: Provenance,
    text: boolean,
  ): Result<ResolvedSkill> {
    const checked = checkSkill(id, files);
    if (!checked.ok) return err("resource_invalid", checked.message);
    if (text) {
      const problem = checkTextSkill(id, files);
      if (problem) return err("resource_invalid", problem);
    }
    return ok({
      id,
      name: nameOf(id),
      version,
      digest,
      ...(checked.description ? { description: checked.description } : {}),
      files,
      provenance,
    });
  }

  /** A skill the mirror holds under its pin, rechecked. Undefined when it holds none. */
  async function mirroredSkill(
    pin: SkillPin,
    text: boolean,
  ): Promise<Result<ResolvedSkill | undefined>> {
    const key: MirrorKey = { kind: "skill", ...pin };
    const entry = await fromMirror(key);
    if (!entry.ok) return entry;
    if (entry.value === undefined) return ok(undefined);
    if (skillDigest(pin.id, pin.version, entry.value.files) !== pin.digest) {
      return err(
        "lock_mismatch",
        `the mirror's copy of skill ${pin.id}@${pin.version} doesn't match ${pin.digest}; remove it`,
      );
    }
    return resolvedSkill(
      pin.id,
      pin.version,
      pin.digest,
      entry.value.files,
      {
        ...entry.value.provenance,
        served: "mirror",
      },
      text,
    );
  }

  /** A skill a backend fetched: its bytes must match the backend's lock. */
  function checkFetchedSkill(s: FetchedSkill, text: boolean): Result<ResolvedSkill> {
    const digest = skillDigest(s.id, s.version, s.files);
    if (!isDigest(s.locked) || digest !== s.locked) {
      return err(
        "lock_mismatch",
        `skill ${s.id}@${s.version} is ${digest}, but the ${s.provenance.origin} lock records ${s.locked || "nothing"}`,
      );
    }
    return resolvedSkill(s.id, s.version, digest, s.files, s.provenance, text);
  }

  function assemble(
    pin: { agent: string; version: string; digest: string },
    files: ResourceFile[],
    skills: ResolvedSkill[],
    provenance: Provenance,
  ): Result<ResolvedBundle> {
    const what = `bundle ${pin.agent}@${pin.version}`;
    const problem = checkFiles(what, files);
    if (problem) return err("resource_invalid", problem);
    const manifest = parseManifest(files);
    if (!manifest.ok) return err("resource_invalid", `${what}: ${manifest.message}`);
    const m = manifest.value;
    if (m.agent !== pin.agent || m.version !== pin.version) {
      return err("lock_mismatch", `${what}'s bundle.yaml says ${m.agent}@${m.version}`);
    }
    const named = m.skills.map((s) => `${s.id}@${s.version}`).join(",");
    const had = skills.map((s) => `${s.id}@${s.version}`).join(",");
    if (named !== had) {
      return err("lock_mismatch", `${what} names the skills [${named}] but carries [${had}]`);
    }
    return ok({
      agent: pin.agent,
      version: pin.version,
      digest: pin.digest,
      files,
      prompts: m.prompts.map((path) => ({
        path,
        text: asText((files.find((f) => f.path === path) as ResourceFile).content) as string,
      })),
      mcp: m.mcp,
      skills,
      provenance,
    });
  }

  async function bundle(
    pin: {
      agent: string;
      version: string;
      digest: string;
    },
    signal: AbortSignal,
  ): Promise<Result<ResolvedBundle>> {
    const what = `bundle ${pin.agent}@${pin.version}`;
    const key: MirrorKey = {
      kind: "bundle",
      id: pin.agent,
      version: pin.version,
      digest: pin.digest,
    };

    // 1. The mirror, keyed by the pin: a hit must match it exactly.
    const kept = await fromMirror(key);
    if (!kept.ok) return kept;
    if (kept.value) {
      const entry = kept.value;
      const pins = entry.skills ?? [];
      if (!pins.every((p) => ID.test(p.id) && VERSION.test(p.version) && isDigest(p.digest))) {
        return err("lock_mismatch", `the mirror's copy of ${what} is damaged; remove it`);
      }
      if (bundleDigest(pin.agent, pin.version, entry.files, pins) !== pin.digest) {
        return err(
          "lock_mismatch",
          `the mirror's copy of ${what} doesn't match ${pin.digest}; remove it`,
        );
      }
      const skills: ResolvedSkill[] = [];
      for (const p of pins) {
        const one = await mirroredSkill(p, false);
        if (!one.ok) return one;
        if (!one.value) {
          return err(
            "lock_mismatch",
            `the mirror's copy of ${what} lacks skill ${p.id}@${p.version}; remove it`,
          );
        }
        skills.push(one.value);
      }
      return assemble(pin, entry.files, skills, { ...entry.provenance, served: "mirror" });
    }

    // 2. The backend. Its lock must record the pin, and its bytes must match its lock.
    if (!backend) {
      return err(
        "resource_unavailable",
        `${what} isn't in the mirror, and there is no catalog to fetch it from`,
      );
    }
    let fetched: Awaited<ReturnType<ResourceBackend["bundle"]>>;
    try {
      fetched = await backend.bundle({ ...pin }, signal);
    } catch (error) {
      return unavailable(`${what} from ${backend.kind}`, error);
    }
    if (!fetched.ok) return fetched;
    const f = fetched.value;
    if (f.locked !== pin.digest) {
      return err(
        "lock_mismatch",
        `the ${backend.kind} lock records ${f.locked} for ${pin.agent}@${pin.version}; the profile pins ${pin.digest}`,
      );
    }
    const skills: ResolvedSkill[] = [];
    for (const s of f.skills) {
      const one = checkFetchedSkill(s, false);
      if (!one.ok) return one;
      skills.push(one.value);
    }
    const pins = skills.map((s) => ({ id: s.id, version: s.version, digest: s.digest }));
    const digest = bundleDigest(pin.agent, pin.version, f.files, pins);
    if (digest !== pin.digest) {
      return err(
        "lock_mismatch",
        `${what} is ${digest}, but its lock and the profile record ${pin.digest}`,
      );
    }
    const resolved = assemble(pin, f.files, skills, f.provenance);
    if (!resolved.ok) return resolved;

    // 3. Keep the verified copy: skills first, so a bundle in the mirror implies its skills.
    for (const s of skills) {
      await store(
        { kind: "skill", id: s.id, version: s.version, digest: s.digest },
        {
          files: s.files,
          provenance: s.provenance,
        },
      );
    }
    await store(key, { files: f.files, skills: pins, provenance: f.provenance });
    return resolved;
  }

  return {
    async resolve(profile, signal) {
      const { spec } = profile;
      const base = {
        profile: profile.name,
        mcp: spec.mcp ?? [],
        context: spec.context,
        ...(spec.resources?.extra_skills ? { extraSkills: spec.resources.extra_skills } : {}),
      };
      const pin = spec.resources?.arr;
      if (!pin) return ok(base);
      if (!ID.test(pin.agent) || !VERSION.test(pin.version) || !isDigest(pin.digest)) {
        return err("resource_invalid", `profile ${profile.name} pins an invalid bundle`);
      }
      const resolved = await bundle(pin, signal);
      if (!resolved.ok) return resolved;
      // A bundle never widens the profile: every MCP server it names must be granted.
      const granted = new Set(base.mcp.map((g) => g.server));
      const extra = resolved.value.mcp.find((m) => !granted.has(m.server));
      if (extra) {
        return err(
          "resource_invalid",
          `bundle ${pin.agent}@${pin.version} names MCP server ${extra.server}, which profile ${profile.name} doesn't grant`,
        );
      }
      return ok({ ...base, bundle: resolved.value });
    },

    async searchSkills(profile, query, loaded, signal) {
      const policy = profile.spec.resources?.extra_skills;
      if (!policy?.search) {
        return err("policy_denied", `profile ${profile.name} doesn't allow extra skills`);
      }
      const namespaces = (policy.namespaces ?? []).filter((n) => NAMESPACE.test(n));
      const room = (policy.max ?? 0) - loaded.extras;
      if (namespaces.length === 0 || room <= 0) {
        return err(
          "policy_denied",
          `profile ${profile.name} allows no more extra skills (${loaded.extras} of ${policy.max ?? 0})`,
        );
      }
      if (!backend) return err("resource_unavailable", "there is no catalog to search");
      const taken = new Set(loaded.taken);
      let found: Awaited<ReturnType<ResourceBackend["search"]>>;
      try {
        found = await backend.search(
          query,
          { namespaces, limit: room + taken.size + SEARCH_SLACK },
          signal,
        );
      } catch (error) {
        return unavailable(`searching ${backend.kind}`, error);
      }
      if (!found.ok) return found;
      const skills: ResolvedSkill[] = [];
      const skipped: { id: string; version: string; reason: string }[] = [];
      for (const c of found.value) {
        if (skills.length >= room) break;
        // The backend filters by namespace too; this doesn't rely on it.
        if (!ID.test(c.id) || !VERSION.test(c.version) || !namespaces.includes(namespaceOf(c.id))) {
          continue;
        }
        if (taken.has(nameOf(c.id))) {
          skipped.push({
            id: c.id,
            version: c.version,
            reason: `a skill named ${nameOf(c.id)} is already loaded`,
          });
          continue;
        }
        let one: Result<ResolvedSkill | undefined> = ok(undefined);
        if (c.locked !== undefined) {
          if (!isDigest(c.locked))
            return err("lock_mismatch", `the lock's digest for ${c.id}@${c.version} is malformed`);
          one = await mirroredSkill({ id: c.id, version: c.version, digest: c.locked }, true);
        }
        if (one.ok && one.value === undefined) {
          let fetched: Awaited<ReturnType<ResourceBackend["skill"]>>;
          try {
            fetched = await backend.skill(c.id, c.version, signal);
          } catch (error) {
            return unavailable(`skill ${c.id}@${c.version} from ${backend.kind}`, error);
          }
          if (!fetched.ok) return fetched;
          const s = fetched.value;
          if (c.locked !== undefined && s.locked !== c.locked) {
            return err(
              "lock_mismatch",
              `skill ${c.id}@${c.version} was found as ${c.locked} but fetched as ${s.locked}`,
            );
          }
          if (c.arrDigest !== undefined && s.provenance.arrLock !== c.arrDigest) {
            return err(
              "lock_mismatch",
              `ARR served ${c.id}@${c.version} as ${s.provenance.arrLock ?? "unpinned"}; its search said ${c.arrDigest}`,
            );
          }
          one = checkFetchedSkill(s, true);
          if (one.ok && one.value) {
            await store(
              { kind: "skill", id: s.id, version: s.version, digest: one.value.digest },
              { files: s.files, provenance: s.provenance },
            );
          }
        }
        if (!one.ok) {
          if (one.error.code !== "resource_invalid") return one;
          skipped.push({ id: c.id, version: c.version, reason: one.error.message });
          continue;
        }
        const skill = one.value as ResolvedSkill;
        skills.push(skill);
        taken.add(skill.name);
      }
      return ok({ skills, skipped });
    },
  };
}

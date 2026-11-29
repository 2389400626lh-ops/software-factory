/**
 * The optional ARR backend (ADR-0003: go with conditions for a self-hosted ARR, never the
 * default). It sits behind `ArrClient`, which the control plane implements with a bot token from
 * the broker; nothing here talks to a registry, and nothing reaches the sandbox.
 *
 * ARR's own lock (release and component pins, ARR's digest algorithm) is checked for consistency
 * and kept as provenance. The factory's digest is computed from the exported bytes, and the
 * resolver compares it with the profile's pin: ARR has no factory lock, so the pin is the lock.
 *
 * Checks, all failing closed:
 * - the server's lock for the release must exist and equal the lock the export was made under;
 * - a searched skill's ARR digest must be a well-formed digest, in the search hit and the fetch;
 * - a fetched skill's bytes must give the ARR digest ARR reported for them, recomputed here with
 *   ARR's own algorithm (`ArrBackendOptions.arrDigest`), so changed bytes under an unchanged
 *   label fail;
 * - the fetch must carry the ARR digest the search reported (the resolver checks it against
 *   `SkillCandidate.arrDigest`).
 */
import { bundleDigest, skillDigest } from "./digest.ts";
import { isDigest, parseManifest } from "./rules.ts";
import {
  err,
  type FetchedSkill,
  ok,
  type Provenance,
  type ResourceBackend,
  type ResourceFile,
  type Result,
  type SearchOptions,
} from "./types.ts";

/** ARR's lock document for a release, as `GET /agents/{id}/versions/{v}/lock` returns it. */
export type ArrLock = {
  digest: string;
  components: { kind: string; name: string; version: string; digest: string }[];
};

/** A release exported in the git catalog's layout: `bundle.yaml`, prompts, and its skills. */
export type ArrExport = {
  lock: ArrLock;
  files: ResourceFile[];
  skills: { id: string; version: string; files: ResourceFile[] }[];
};

export type ArrSkillHit = { id: string; version: string; description: string; arrDigest: string };

export interface ArrClient {
  /** Private catalogs require fresh authorization on each resolution. */
  readonly privateCatalog?: true;
  /** The server's lock for a published release, or undefined when there is none. */
  lock(agent: string, version: string, signal: AbortSignal): Promise<Result<ArrLock | undefined>>;
  /** A strict export of the release (`--strict`), passing no secrets. */
  export(agent: string, version: string, signal: AbortSignal): Promise<Result<ArrExport>>;
  /** ARD search over approved text skills in the namespaces given. */
  search(
    query: string,
    options: SearchOptions,
    signal: AbortSignal,
  ): Promise<Result<ArrSkillHit[]>>;
  /** One approved skill release, with ARR's digest for it. */
  skill(
    id: string,
    version: string,
    signal: AbortSignal,
  ): Promise<Result<{ files: ResourceFile[]; arrDigest: string }>>;
}

export type ArrBackendOptions = {
  /**
   * ARR's digest of one skill release, computed with ARR's own algorithm over the files it
   * exported. The control plane supplies the implementation that matches its ARR version; a
   * searched skill's bytes are checked against the digest ARR reported with it.
   */
  arrDigest(skill: { id: string; version: string; files: readonly ResourceFile[] }): string;
};

function sameLock(a: ArrLock, b: ArrLock): boolean {
  const norm = (l: ArrLock) =>
    JSON.stringify([
      l.digest,
      [...l.components]
        .map((c) => [c.kind, c.name, c.version, c.digest])
        .sort((x, y) => (x.join("\0") < y.join("\0") ? -1 : 1)),
    ]);
  return norm(a) === norm(b);
}

export function createArrBackend(client: ArrClient, options: ArrBackendOptions): ResourceBackend {
  const provenance = (arrLock?: string): Provenance => ({
    served: "arr",
    origin: "arr",
    ...(arrLock ? { arrLock } : {}),
  });
  return {
    kind: "arr",
    ...(client.privateCatalog ? { privateCatalog: true as const } : {}),
    async bundle(pin, signal) {
      const server = await client.lock(pin.agent, pin.version, signal);
      if (!server.ok) return server;
      if (!server.value) {
        return err("resource_not_found", `ARR has no published ${pin.agent}@${pin.version}`);
      }
      const exported = await client.export(pin.agent, pin.version, signal);
      if (!exported.ok) return exported;
      if (!sameLock(server.value, exported.value.lock)) {
        return err(
          "lock_mismatch",
          `ARR's export of ${pin.agent}@${pin.version} disagrees with the server's lock ${server.value.digest}`,
        );
      }
      const manifest = parseManifest(exported.value.files);
      if (!manifest.ok)
        return err("resource_invalid", `ARR ${pin.agent}@${pin.version}: ${manifest.message}`);
      const want = manifest.value.skills.map((s) => `${s.id}@${s.version}`).join(",");
      const got = exported.value.skills.map((s) => `${s.id}@${s.version}`).join(",");
      if (want !== got) {
        return err(
          "lock_mismatch",
          `ARR's export of ${pin.agent}@${pin.version} carries other skills than its bundle.yaml names`,
        );
      }
      if (client.privateCatalog) {
        for (const skill of exported.value.skills) {
          const pins = server.value.components.filter(
            (pin) => pin.kind === "skill" && pin.name === skill.id && pin.version === skill.version,
          );
          try {
            if (
              pins.length !== 1 ||
              !isDigest(pins[0]?.digest) ||
              options.arrDigest(skill) !== pins[0].digest
            )
              return err(
                "lock_mismatch",
                "Private ARR pack skill disagrees with its component pin",
              );
          } catch {
            return err("lock_mismatch", "Private ARR pack component digest could not be verified");
          }
        }
      }
      const prov = provenance(server.value.digest);
      const skills: FetchedSkill[] = exported.value.skills.map((s) => ({
        ...s,
        locked: skillDigest(s.id, s.version, s.files),
        provenance: prov,
      }));
      return ok({
        locked: bundleDigest(
          pin.agent,
          pin.version,
          exported.value.files,
          skills.map((s) => ({ id: s.id, version: s.version, digest: s.locked })),
        ),
        files: exported.value.files,
        skills,
        provenance: prov,
      });
    },
    async skill(id, version, signal) {
      const got = await client.skill(id, version, signal);
      if (!got.ok) return got;
      const reported = got.value.arrDigest;
      if (!isDigest(reported)) {
        return err("lock_mismatch", `ARR served ${id}@${version} without a well-formed digest`);
      }
      let actual: string;
      try {
        actual = options.arrDigest({ id, version, files: got.value.files });
      } catch (error) {
        return err(
          "lock_mismatch",
          `ARR's digest of ${id}@${version} can't be computed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (actual !== reported) {
        return err(
          "lock_mismatch",
          `the bytes ARR served for ${id}@${version} give ${actual}, but ARR reported ${reported}`,
        );
      }
      return ok({
        id,
        version,
        locked: skillDigest(id, version, got.value.files),
        files: got.value.files,
        provenance: provenance(got.value.arrDigest),
      });
    },
    async search(query, searchOptions, signal) {
      const hits = await client.search(query, searchOptions, signal);
      if (!hits.ok) return hits;
      const bad = hits.value.find((h) => !isDigest(h.arrDigest));
      if (bad) {
        return err(
          "lock_mismatch",
          `ARR's search found ${bad.id}@${bad.version} without a well-formed digest`,
        );
      }
      return ok(
        // ARR has no factory digest for a skill: the resolver holds the fetch to ARR's own.
        hits.value.slice(0, searchOptions.limit).map((h, i) => ({
          id: h.id,
          version: h.version,
          arrDigest: h.arrDigest,
          description: h.description,
          score: hits.value.length - i,
        })),
      );
    },
  };
}

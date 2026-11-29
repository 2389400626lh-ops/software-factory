/** The coordinator's profile resolver over its reviewed git catalog and durable mirror. */
import { Buffer } from "node:buffer";
import { parseSkillRef } from "@agentrail/agent-stage";
import {
  createFsMirror,
  createGitCatalog,
  createResourceResolver,
  type GitCatalogOptions,
  MAX_QUERY_BYTES,
  type ResolvedSkill,
  type ResolverOptions,
  type ResourceFile,
  type ResourceResolver,
} from "@agentrail/resources";
import {
  type AttemptProfileResolution,
  type BlobStore,
  canonical,
  type ProfileArchive,
  type ProfileArchiveFile,
} from "@agentrail/workflow";

export type WireResourcesOptions = {
  catalog: GitCatalogOptions;
  mirrorDir: string;
  blobs: Pick<BlobStore, "put">;
  mcpGateway?: ResolverOptions["mcpGateway"];
};

const archiveFiles = (files: readonly ResourceFile[]): ProfileArchiveFile[] =>
  files.map(({ path, content, executable }) => ({
    path,
    contentBase64: Buffer.from(content).toString("base64"),
    ...(executable ? { executable } : {}),
  }));

const archiveSkill = ({ id, name, version, digest, files }: ResolvedSkill, extra: boolean) => ({
  id,
  name,
  version,
  digest,
  extra,
  files: archiveFiles(files),
});

export function wireResources(
  options: WireResourcesOptions,
): AttemptProfileResolution & Pick<ResourceResolver, "searchSkills"> {
  const resolver = createResourceResolver({
    backend: createGitCatalog(options.catalog),
    mirror: createFsMirror(options.mirrorDir),
    ...(options.mcpGateway ? { mcpGateway: options.mcpGateway } : {}),
  });

  return {
    searchSkills: resolver.searchSkills,
    async resolve({ profile, query, agentSkillRefs }, signal) {
      signal.throwIfAborted();
      const resolved = await resolver.resolve(profile, signal);
      if (!resolved.ok) return resolved;
      const { bundle } = resolved.value;
      const bundled = bundle?.skills ?? [];
      const skills = bundled.map((skill) => archiveSkill(skill, false));
      if (query !== undefined && resolved.value.extraSkills?.search) {
        const taken = bundled.map((skill) => skill.name);
        for (const ref of agentSkillRefs ?? []) {
          const parsed = parseSkillRef(ref);
          if (parsed.ok) taken.push(parsed.value.name);
        }
        // Search uses only the title, bounded to the resolver's UTF-8 limit.
        const bytes = new TextEncoder().encode(query.slice(0, MAX_QUERY_BYTES));
        const bounded = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
          bytes.subarray(0, MAX_QUERY_BYTES),
          { stream: true },
        );
        const extra = await resolver.searchSkills(profile, bounded, { taken, extras: 0 }, signal);
        if (!extra.ok) return extra;
        skills.push(...extra.value.skills.map((skill) => archiveSkill(skill, true)));
      }
      const bundleRef = bundle && {
        agent: bundle.agent,
        version: bundle.version,
        digest: bundle.digest,
      };
      const archive: ProfileArchive = {
        format: 1,
        profile: profile.name,
        ...(bundle && bundleRef
          ? { bundle: { ...bundleRef, files: archiveFiles(bundle.files), prompts: bundle.prompts } }
          : {}),
        skills,
      };
      signal.throwIfAborted();
      try {
        const hash = await options.blobs.put(canonical(archive), "application/json");
        signal.throwIfAborted();
        return {
          ok: true,
          value: {
            profile: archive.profile,
            ...(bundleRef ? { bundle: bundleRef } : {}),
            skills: skills.map(({ files: _files, ...ref }) => ref),
            mcp: bundle?.mcp ?? [],
            archive: hash,
          },
        };
      } catch {
        signal.throwIfAborted();
        return {
          ok: false,
          error: {
            code: "resource_unavailable",
            message: `Could not store the archive for profile ${profile.name}.`,
            retryable: true,
          },
        };
      }
    },
  };
}

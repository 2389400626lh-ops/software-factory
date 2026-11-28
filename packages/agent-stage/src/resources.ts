/** Resources a worker installs from the archive named by its coordinator-built request. */
import { Buffer } from "node:buffer";
import type { AgentStageRequest, BlobStore, ProfileArchive } from "@agentrail/workflow";
import { fail, ok, type Step } from "./errors.ts";
import { sha256Ref } from "./hash.ts";
import {
  combineSkills,
  type FetchedSkill,
  fromResolved,
  SKILL_NAME,
  safeSkillPath,
} from "./skills.ts";

type AttemptResources = {
  skills: readonly FetchedSkill[];
  mcpServers?: Readonly<Record<string, string>>;
};

/** Read and check the archive outside the sandbox, using the same blob interface on both workers. */
export async function loadAttemptResources(
  request: AgentStageRequest,
  blobs: Pick<BlobStore, "get">,
  ownSkills: readonly FetchedSkill[],
  leaseMcpServers?: Readonly<Record<string, string>>,
): Promise<Step<AttemptResources>> {
  const ref = request.resources;
  if (!ref)
    return ok({ skills: ownSkills, ...(leaseMcpServers ? { mcpServers: leaseMcpServers } : {}) });

  let blob: Awaited<ReturnType<BlobStore["get"]>>;
  try {
    blob = await blobs.get(ref.archive);
  } catch {
    return fail("resource_unavailable", "Could not read the resolved profile archive.", true);
  }
  if (!blob) return fail("resource_unavailable", "The resolved profile archive is missing.", true);
  if (sha256Ref(blob.content) !== ref.archive)
    return fail("lock_mismatch", "The profile archive does not match the request's hash.", false);

  let profileSkills: FetchedSkill[];
  try {
    const archive: ProfileArchive = JSON.parse(new TextDecoder().decode(blob.content));
    if (archive.format !== 1 || archive.profile !== ref.profile || !Array.isArray(archive.skills))
      return fail("resource_invalid", "The resolved profile archive has an invalid format.", false);
    for (const skill of archive.skills) {
      if (
        typeof skill.name !== "string" ||
        !SKILL_NAME.test(skill.name) ||
        !Array.isArray(skill.files) ||
        !skill.files.every(
          (file) =>
            typeof file.path === "string" &&
            safeSkillPath(file.path) &&
            typeof file.contentBase64 === "string",
        )
      ) {
        return fail(
          "resource_invalid",
          "The resolved profile archive contains an invalid skill.",
          false,
        );
      }
    }
    profileSkills = fromResolved(
      archive.skills.map(({ files, ...skill }) => ({
        ...skill,
        files: files.map(({ path, contentBase64 }) => ({
          path,
          content: Buffer.from(contentBase64, "base64"),
        })),
      })),
    );
  } catch {
    return fail("resource_invalid", "Could not decode the resolved profile archive.", false);
  }

  const skills = combineSkills(ownSkills, profileSkills);
  if (!skills.ok) return skills;
  // When the worker opened a lease-bound gateway, use that authenticated route for tool calls.
  const mcpServers =
    leaseMcpServers ??
    (ref.mcp.length > 0
      ? Object.fromEntries(ref.mcp.map(({ server, url }) => [server, url]))
      : undefined);
  return ok({ skills: skills.value, ...(mcpServers ? { mcpServers } : {}) });
}

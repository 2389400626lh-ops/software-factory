import {
  createForgeEffectors,
  type createGitLabClient,
  type ForgeEffectorOptions,
} from "@agentrail/forges";

export function createGitLabEffectors(
  client: ReturnType<typeof createGitLabClient>,
  options: ForgeEffectorOptions,
) {
  return createForgeEffectors(client, options);
}

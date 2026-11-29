import {
  type createBitbucketClient,
  createForgeEffectors,
  type ForgeEffectorOptions,
} from "@agentrail/forges";

export function createBitbucketEffectors(
  client: ReturnType<typeof createBitbucketClient>,
  options: ForgeEffectorOptions,
) {
  return createForgeEffectors(client, options);
}

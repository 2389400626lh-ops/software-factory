import type { Principal } from "@agentrail/contracts";
import { hashBytes } from "./canonical.ts";
import type { EffectRequest, EffectResult } from "./contract.ts";
import type { EffectRecord, RunView } from "./state.ts";
/** Trusted publication adapter. Prepare the exact outward bytes and destination once.
 * submit must deliver only that captured payload, under the original idempotency key. */
export type RestrictedPublication = {
  prepare(
    request: EffectRequest,
    signal: AbortSignal,
  ): Promise<{
    bytes: Uint8Array;
    destination: string;
    submit(signal: AbortSignal): Promise<EffectResult>;
  }>;
  decision(binding: {
    childRunId: string;
    sourceHash: string;
    derivativeHash: string;
    outputHash: string;
    destination: string;
  }): Promise<
    | {
        purpose: "declassify";
        childRunId: string;
        sourceHash: string;
        derivativeHash: string;
        outputHash: string;
        destination: string;
        actor: Principal;
        canReadSource: boolean;
      }
    | undefined
  >;
};
export async function dispatchRestrictedPublication(
  authority: RestrictedPublication | undefined,
  after: RunView,
  fx: EffectRecord,
  request: EffectRequest,
  automatic: boolean,
  signal: AbortSignal,
): Promise<EffectResult | undefined> {
  if (!/^(github|gitlab|azure_devops|forgejo)\./.test(fx.effect)) return undefined;
  const sources = (after.inputs ?? [])
    .filter((input) => input.classification === "restricted")
    .map((input) => ({ sourceHash: input.sourceHash, derivativeHash: input.hash }));
  const output = fx.artifactHash ?? fx.params?.responseHash;
  if (
    typeof output === "string" &&
    !sources.length &&
    after.versions.some((v) => v.hash === output && v.sensitivity === "restricted")
  )
    sources.push({ sourceHash: output, derivativeHash: output });
  if (!sources.length) return undefined;
  const denied: EffectResult = {
    ok: false,
    error: {
      code: "publication_refused",
      message: "Publication requires a human release of the exact output to this destination.",
    },
    retryable: false,
  };

  if (!authority || automatic) return denied;
  const publication = await authority.prepare(request, signal);
  if (!publication.destination) return denied;
  const outputHash = hashBytes(publication.bytes);
  for (const source of sources) {
    const binding = {
      ...source,
      childRunId: after.runId,
      outputHash,
      destination: publication.destination,
    };
    const d = await authority.decision(binding);
    if (
      !d ||
      d.purpose !== "declassify" ||
      d.canReadSource !== true ||
      d.actor.kind !== "user" ||
      !d.actor.id ||
      d.childRunId !== binding.childRunId ||
      d.sourceHash !== source.sourceHash ||
      d.derivativeHash !== source.derivativeHash ||
      d.outputHash !== outputHash ||
      d.destination !== publication.destination
    )
      return denied;
  }
  return publication.submit(signal);
}

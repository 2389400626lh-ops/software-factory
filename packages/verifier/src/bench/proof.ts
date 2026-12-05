import { type KeyObject, sign, verify } from "node:crypto";
import {
  type BenchEnvironment,
  type BenchManifest,
  type SignedBenchProof,
  validateRef,
} from "@agentrail/contracts";
import { type BenchLease, canonicalJson, digestOfSync } from "@agentrail/gates";

export type BenchInputs = Pick<
  BenchManifest,
  | "harnessHash"
  | "oracleHash"
  | "inputHash"
  | "baselineHash"
  | "candidateHash"
  | "seed"
  | "measurementOrder"
>;

export function benchManifest(
  lease: BenchLease,
  environment: BenchEnvironment,
  inputs: BenchInputs,
): BenchManifest {
  const manifest = {
    ...structuredClone(inputs),
    version: 1 as const,
    environment: structuredClone(environment),
    environmentFingerprint: digestOfSync(environment),
    passId: lease.passId,
    leaseId: lease.leaseId,
    expiresAt: lease.expiresAt,
  };
  return manifest;
}

export function signManifest(
  manifest: BenchManifest,
  keyId: string,
  key: KeyObject,
): SignedBenchProof {
  if (!validateRef("domain.schema.json#/$defs/BenchManifest", manifest).ok)
    throw new Error("Invalid bench manifest");
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519" || !keyId)
    throw new Error("Invalid bench signing key");
  return {
    manifest,
    algorithm: "Ed25519",
    keyId,
    signature: sign(null, Buffer.from(canonicalJson(manifest)), key).toString("base64"),
  };
}

/** Use the accepted environment, approved inputs and current lease from trusted state.
 * For journal replay, supply the recorded verification time and lease at that event. */
export function verifyBenchProof(
  proof: unknown,
  expected: {
    lease: BenchLease;
    environment: BenchEnvironment;
    inputs: BenchInputs;
    now: number;
    keys: ReadonlyMap<string, KeyObject>;
  },
): boolean {
  const parsed = validateRef<SignedBenchProof>("domain.schema.json#/$defs/SignedBenchProof", proof);
  if (!parsed.ok) return false;
  const { manifest, keyId, signature } = parsed.value;
  const key = expected.keys.get(keyId);
  if (
    key?.type !== "public" ||
    key.asymmetricKeyType !== "ed25519" ||
    !Number.isFinite(expected.now) ||
    !(expected.now < Date.parse(expected.lease.expiresAt))
  )
    return false;
  const bytes = canonicalJson(manifest);
  return (
    bytes === canonicalJson(benchManifest(expected.lease, expected.environment, expected.inputs)) &&
    verify(null, Buffer.from(bytes), key, Buffer.from(signature, "base64"))
  );
}

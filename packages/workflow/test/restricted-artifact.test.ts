import type { ArtifactManifest, Sha256 } from "@agentrail/contracts";
import { expect, it } from "vitest";
import { hashBytes } from "../src/canonical.ts";
import {
  hydrateRestrictedArtifact,
  prepareRestrictedArtifact,
  validRestrictedArtifact,
} from "../src/decide/artifacts.ts";

it("verifies actual legacy transcript length, keeps the manifest private and validates the closed handle", async () => {
  const content = new TextEncoder().encode("private bytes"),
    hash = hashBytes(content);
  const db = new Map<Sha256, { content: Uint8Array; mediaType: string }>([
    [hash, { content, mediaType: "application/x-ndjson" }],
  ]);
  const blobs = {
    async put(value: Uint8Array | string, mediaType: string) {
      const content = typeof value === "string" ? new TextEncoder().encode(value) : value;
      const key = hashBytes(content);
      db.set(key, { content, mediaType });
      return key;
    },
    async get(h: Sha256) {
      return db.get(h) ?? null;
    },
  };
  const stage = { id: "test", attempt: 1 };
  const manifest: ArtifactManifest = {
    name: "private_name",
    type: "harness/transcript",
    schemaVersion: 1,
    producedBy: { stage, runId: "r_test" },
    createdAt: new Date(0).toISOString(),
    derivedFrom: [],
    hash,
    sizeBytes: 0,
    sensitivity: "restricted",
  };
  const binding = {
    artifactId: "a_01",
    runId: "r_test",
    stage,
    kind: manifest.type,
    slot: "transcript" as const,
  };
  const event = await prepareRestrictedArtifact(blobs, manifest, binding);
  expect(validRestrictedArtifact(event.payload)).toBe(true);
  expect(
    (await hydrateRestrictedArtifact(event.payload, blobs, async () => true))?.manifest.name,
  ).toBe(manifest.name);
  expect(await hydrateRestrictedArtifact(event.payload, blobs, async () => false)).toBeUndefined();
  expect(validRestrictedArtifact({ ...event.payload, title: "private" })).toBe(false);
  expect(event.payload.blob.sizeBytes).toBe(content.length);
  expect(JSON.stringify(event)).not.toContain("private");
  await expect(
    prepareRestrictedArtifact(blobs, { ...manifest, sizeBytes: 10 }, binding),
  ).rejects.toThrow();
});

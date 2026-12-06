import { expect, it } from "vitest";
import {
  canonicalReservationOrder,
  manifestDigest,
  topologicalMergeOrder,
  validateChangeGroupManifest,
} from "../src/index.ts";
import { manifest, member } from "./fixture.ts";

it("rejects malformed revisions, membership and dependencies", () => {
  for (const members of [
    [],
    [member("a"), member("a")],
    [member("a", ["b"])],
    [member("a", ["a"])],
    [member("a", ["b"]), member("b", ["a"])],
    [{ ...member("a"), headSha: "short" }],
    [{ ...member("a"), artifactHash: "bad" }],
  ])
    expect(validateChangeGroupManifest({ ...manifest, members }).ok).toBe(false);
});
it("uses stable DAG ties and binds all policy and revision fields", () => {
  const m = { ...manifest, members: [member("z"), member("b", ["a"]), member("a")] };
  expect(canonicalReservationOrder(manifest)).toEqual(["a", "c", "z"]);
  expect(topologicalMergeOrder(m)).toEqual(["a", "b", "z"]);
  expect(manifestDigest(m)).toBe(manifestDigest({ ...m, members: [...m.members].reverse() }));
  for (const change of [
    { riskTier: "medium" as const },
    { requiredApprovals: 2 },
    { targetRef: "release" },
  ])
    expect(manifestDigest({ ...m, members: m.members.map((r) => ({ ...r, ...change })) })).not.toBe(
      manifestDigest(m),
    );
});
it("requires a trusted transaction backend covering every named ref on the same forge", () => {
  const m = {
    ...manifest,
    mode: "atomic" as const,
    members: manifest.members.map((r) => ({ ...r, atomicTransactionBackend: "one" })),
  };
  const backend = { backendId: "one", covers: () => true };
  expect(validateChangeGroupManifest(m, backend).ok).toBe(true);
  for (const unsupported of [
    validateChangeGroupManifest(m),
    validateChangeGroupManifest(m, { ...backend, covers: () => false }),
    validateChangeGroupManifest(
      {
        ...m,
        members: [
          ...m.members,
          { ...member("other"), forgeId: "other", atomicTransactionBackend: "one" },
        ],
      },
      backend,
    ),
  ])
    expect(unsupported).toEqual({ ok: false, error: "atomic_unsupported" });
});

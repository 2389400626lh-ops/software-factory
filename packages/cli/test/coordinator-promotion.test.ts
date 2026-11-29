import { expect, it } from "vitest";
import { assessHolderFence, parseCoordinatorArgs } from "../src/coordinator.ts";

it("requires positive revocation or a deployment-wide expiry after verified isolation", () => {
  const config = {
    version: 1 as const,
    revision: 1,
    maxCapabilityLifetimeMs: 100,
    epochs: [],
    candidates: [],
    holders: ["forge"],
  };
  const evidence = {
    holder: "forge",
    bounded: true,
    revoked: false,
    isolatedAt: 100,
    rotate: ["forge_key_rotated" as const],
  };
  expect(assessHolderFence(config, true, [evidence], 199).closed).toEqual([]);
  expect(assessHolderFence(config, true, [evidence], 200)).toEqual({
    isolated: true,
    required: ["old_coordinator_stopped", "forge_key_rotated"],
    closed: ["forge"],
  });
  expect(assessHolderFence(config, true, [{ ...evidence, bounded: false }], 10000).closed).toEqual(
    [],
  );
});

it("parses recovery confirmations and rejects an unfenced restore of authority", () => {
  expect(
    parseCoordinatorArgs([
      "promote",
      "--recover",
      "--confirm",
      "old_coordinator_stopped,forge_key_rotated",
      "--allow-missing-blobs",
    ]),
  ).toMatchObject({ command: "coordinator", args: { kind: "recover", allowMissingBlobs: true } });
  expect(parseCoordinatorArgs(["promote", "--recover"])).toMatchObject({ command: "error" });
});

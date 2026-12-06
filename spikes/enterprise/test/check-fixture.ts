import { expect, it } from "vitest";
import { runFixtures } from "../src/fixtures.ts";
import type { Capability } from "../src/matrix.ts";

export function conformance(capability: Capability, scenario: string) {
  it(scenario, async () => {
    const r = await runFixtures(capability);
    expect(r.observations.filter((o) => o.startsWith("Fixture failed"))).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.clean).toBe(true);
  }, 180000);
}

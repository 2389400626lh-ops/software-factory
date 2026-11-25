import { validate } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { verifyRunIdFor, workItemIdFor } from "../src/index.ts";

describe("verify identity rules", () => {
  it("gives the same ids for the same pull request, whatever the case", async () => {
    const a = await verifyRunIdFor("github.com", "Acme/Web", 913);
    const b = await verifyRunIdFor("GitHub.com", "acme/web", 913);
    expect(a).toBe(b);
    expect(a).toMatch(/^r_[0-9a-f]{32}$/);
    expect((await workItemIdFor("github.com", "acme/web", 913)).slice(2)).toBe(a.slice(2));
  });

  it("gives different ids for different pull requests and hosts", async () => {
    const ids = await Promise.all([
      verifyRunIdFor("github.com", "acme/web", 913),
      verifyRunIdFor("github.com", "acme/web", 914),
      verifyRunIdFor("github.example.com", "acme/web", 913),
    ]);
    expect(new Set(ids).size).toBe(3);
  });

  it("produces ids the schemas accept", async () => {
    const runId = await verifyRunIdFor("github.com", "acme/web", 1);
    const event = {
      id: "local:1",
      node: "local",
      seq: 1,
      hlc: "001795424420000:0000:local",
      stream: `run:${runId}`,
      occurredAt: "2026-11-24T00:00:00.000Z",
      actor: { kind: "system", component: "verifier" },
      type: "run.status_changed",
      typeVersion: 1,
      payload: { runId, from: "queued", to: "verifying", reason: "start" },
    };
    const result = validate("Event", event);
    if (!result.ok) console.error(JSON.stringify(result));
    expect(result.ok).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { setup } from "./fixture.ts";

describe("dev.issue-to-pr, low risk", () => {
  it("runs from a work item to a merged pull request", async () => {
    const t = await setup();
    const runId = await t.submit();
    await t.drain();
    let v = await t.view(runId);
    expect(v.status).toBe("awaiting_approval");
    expect(v.current.kind).toBe("approval");
    expect((await t.decide(runId, "approve")).ok).toBe(true);
    await t.drain();
    v = await t.view(runId);
    expect(v.status).toBe("succeeded");
    const report = await t.checkLog();
    expect(report.matches).toBe(true);
  });
});

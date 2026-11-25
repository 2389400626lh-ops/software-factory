import { expect, it } from "vitest";
import { setup } from "../../../workflow/test/fixture.ts";
import { replayOpenStore } from "../../src/replay.ts";

// RPL-01: this log is positively identified as a workflow run by its agent-stage and lease events.
it.skip("reports a missing live projection for a terminal workflow run", async () => {
  const t = await setup({ agents: { triage: [{ no_op: "Already fixed" }] } });
  const id = await t.submit();
  await t.drain();
  expect((await t.view(id)).status).toBe("no_op");
  await t.store.transaction((tx) => tx.removeProjection(JSON.stringify(["run", `run:${id}`])));
  const result = await replayOpenStore(t.store, ":memory:");
  expect(result.ok).toBe(false);
});

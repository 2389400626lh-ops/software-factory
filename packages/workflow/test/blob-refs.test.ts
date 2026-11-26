import { expect, it } from "vitest";
import { runBlobReferences } from "../src/index.ts";
import { requester, setup } from "./fixture.ts";

it("names every blob a run's events make the coordinator read, and only blobs it holds", async () => {
  const t = await setup({
    transcripts: true,
    agents: { triage: [{ question: "Which branch?" }, "submit"] },
    gates: ["failed", "satisfied"],
  });
  const id = await t.submit();
  await t.drain();
  const v = await t.view(id);
  if (v.current.kind !== "question") throw new Error("expected a question");
  await t.act(id, { kind: "answer", questionId: v.current.questionId, text: "main" }, requester);
  await t.drain();
  const events = await t.events(id);
  const refs = new Set(events.flatMap((e) => [...runBlobReferences(e)]));
  // The pinned configuration, the triage result, transcripts, resume bundles, gate feedback.
  expect(refs.has((await t.view(id)).configDigest)).toBe(true);
  expect(refs.size).toBeGreaterThan(4);
  for (const hash of refs) expect(await t.blobs.get(hash), hash).not.toBeNull();
  // A git change's hash is of its commits, never a blob.
  const change = (await t.view(id)).artifacts.change;
  expect(change).toBeDefined();
  expect(refs.has(change?.hash ?? "")).toBe(false);
  // Feedback for the attempt after the failed gate pass is referenced.
  const retry = events.find((e) => e.type === "stage.retry_scheduled");
  const feedback = (retry?.payload as { feedback?: string } | undefined)?.feedback;
  expect(feedback === undefined || refs.has(feedback)).toBe(true);
});

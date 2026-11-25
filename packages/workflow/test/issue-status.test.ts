import { expect, it } from "vitest";
import { requester, setup } from "./fixture.ts";

it("quotes a question, names the blocked gate and gives the requester a next step", async () => {
  const t = await setup({
    agents: { triage: [{ question: "Which branch?\nIs it stable?" }, "submit"] },
    gates: [{ outcome: "error", gate: "tests" }],
  });
  const id = await t.submit();
  await t.drain();
  const question = (await t.view(id)).current;
  if (question.kind !== "question") throw Error("Missing question");
  expect(t.effectors.calls.at(-1)?.params.body).toContain("> Which branch?\n> Is it stable?");
  await t.act(id, { kind: "answer", questionId: question.questionId, text: "main" }, requester);
  await t.drain();
  expect(t.effectors.calls.at(-1)?.params.body).toContain(
    "The tests gate is blocking this run. The factory operator can repair the check and retry it.",
  );
  expect((await t.checkLog()).matches).toBe(true);
});

it("records a refused status update and still runs the workflow to its own outcome", async () => {
  const t = await setup({ effects: { "github.comment": ["retryable"] } });
  const id = await t.submit();
  await t.drain();
  expect((await t.view(id)).status).toBe("awaiting_approval");
  expect(
    (await t.events(id)).filter((e) => e.type === "effect.failed").map((e) => e.payload),
  ).toContainEqual(expect.objectContaining({ effect: "github.comment", retryable: false }));
  await t.decide(id, "approve");
  await t.drain();
  expect((await t.view(id)).status).toBe("succeeded");
  const failed = await setup({ agents: { triage: [{ fail: "checkout unavailable" }] } });
  await failed.submit();
  await failed.drain();
  expect(failed.effectors.calls.at(-1)?.params.body).toContain("The run failed during triage.");
});

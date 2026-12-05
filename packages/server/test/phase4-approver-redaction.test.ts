import { API_ROUTES, type RunDetailResponse } from "@agentrail/contracts";
import { expect, it } from "vitest";
import { memorySource } from "../src/index.ts";
import { demoApp, demoEvents, OWNER, readFrames } from "./helpers.ts";

it("blinds shadow approval requests in the approval view, timeline and event stream", async () => {
  const history = demoEvents();
  const approval = history.find((e) => e.type === "approval.requested")!;
  Object.assign(approval.payload, {
    autonomyMode: "shadow",
    wouldAutoApprove: true,
    authority: {
      scopeKey: "sha256:" + "1".repeat(64),
      policyDigest: "sha256:" + "2".repeat(64),
      epoch: 1,
      transitionId: "shadow",
      transitionSeq: 1,
      teamSwitchGen: 1,
      globalSwitchGen: 1,
      mode: "shadow",
      shadowPrediction: { wouldAutoApprove: true, vetoes: [] },
    },
  });
  const id = approval.payload.runId;
  const { request, api } = demoApp({ source: memorySource(history, { owner: OWNER }) });
  const path = API_ROUTES.run.replace(":id", id);
  const response = await request(path);
  const body = (await response.json()) as RunDetailResponse;
  expect(body.events.find((e) => e.id === approval.id)).toMatchObject({
    type: "approval.requested",
    payload: { autonomyMode: "shadow" },
  });
  expect(JSON.stringify(body)).not.toMatch(/"authority"|"wouldAutoApprove"/);
  const prior = history[history.indexOf(approval) - 1]!;
  const stream = await request(API_ROUTES.runEvents.replace(":id", id), {
    headers: { "last-event-id": prior.id },
  });
  try {
    const frames = await readFrames(stream.body!, 1);
    expect(frames.events[0]?.id).toBe(approval.id);
    expect(JSON.stringify(frames.events)).not.toMatch(/"authority"|"wouldAutoApprove"/);
  } finally {
    api.closeStreams();
  }
  expect(approval.payload.authority).toBeDefined();
});

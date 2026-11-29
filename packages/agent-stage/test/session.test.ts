import type { HarnessCapabilities, HarnessSession } from "@agentrail/harness";
import { type Sandbox, SandboxError } from "@agentrail/sandbox";
import type { GuidanceDelivery, LiveGuidance, LiveSession } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { liveGuidance, startPreview } from "../src/session.ts";

function checkGuidanceTurn(secondMode: LiveGuidance["mode"]) {
  let receive: (guide: LiveGuidance) => void = () => {};
  const deliveries: GuidanceDelivery[] = [];
  const live: LiveSession = {
    onGuidance(listener) {
      receive = listener;
      return () => {};
    },
    delivered: (d) => deliveries.push(d),
  };
  let interruptions = 0;
  const session = {
    sessionId: "recorded-session",
    async interrupt() {
      interruptions++;
    },
  } as HarnessSession;
  const guiding = liveGuidance(live, session, {
    sessions: { supportsResume: true },
    turns: { supportsInterrupt: true },
  } as HarnessCapabilities);
  const send = (id: string, mode: LiveGuidance["mode"]) =>
    receive({
      id,
      from: { kind: "user", id: "owner" },
      mode,
      message: id,
      at: "2026-11-27T00:00:00Z",
    });

  guiding.begin(true);
  send("first", "next_turn");
  expect(interruptions).toBe(0);
  send("second", secondMode);
  send("third", "interrupt");
  expect(interruptions).toBe(1);
  const turn = guiding.next(guiding.end());
  expect(turn?.prompt).toMatch(/first[\s\S]*second[\s\S]*third/);
  expect(deliveries).toEqual([]);
  if (!turn) throw Error("missing guidance turn");
  guiding.delivered(turn.delivery);
  guiding.begin(true);
  expect(interruptions).toBe(1);
  expect(deliveries).toEqual([
    { id: "first", outcome: "next_turn" },
    { id: "second", outcome: secondMode === "interrupt" ? "interrupted" : "next_turn" },
    { id: "third", outcome: secondMode === "interrupt" ? "next_turn" : "interrupted" },
  ]);
  expect(guiding.next()).toBeUndefined();
}

it("interrupts behind queued next-turn guidance and preserves FIFO delivery", () => {
  checkGuidanceTurn("next_turn");
});

it("delivers two queued interrupts together without interrupting their follow-up", () => {
  checkGuidanceTurn("interrupt");
});

it("notes an unavailable preview without starting its command", async () => {
  const notes: string[] = [];
  const failed = Promise.withResolvers<void>();
  let commands = 0;
  const sandbox = {
    async expose() {
      throw new SandboxError("unsupported", "Docker preview unavailable; no preview");
    },
    async exec() {
      commands++;
      throw new Error("Unexpected preview command");
    },
  } as unknown as Sandbox;
  const close = startPreview({
    preview: { port: 3000, command: "preview app" },
    sandbox,
    session: {
      onGuidance: () => () => {},
      delivered() {},
      async previewFailed() {
        failed.resolve();
      },
    },
    signal: new AbortController().signal,
    cwd: "/work",
    env: {},
    note: (message) => notes.push(message),
  });
  try {
    await failed.promise;
    expect(notes).toEqual([expect.stringMatching(/could not .* so the run has no preview/)]);
    expect(commands).toBe(0);
  } finally {
    await close();
  }
});

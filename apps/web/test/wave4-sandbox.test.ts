/**
 * Wave 4 (P2-43), the Sandbox tab: the live session of the attempt running now, live guidance for
 * its steerers only, and previews opened in a new tab (`rel="noopener noreferrer"`), never in a
 * frame. Rendered on the server with the team demo, as each person.
 */
import type { PreviewView } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  LiveSession,
  LiveSessionPanel,
  SessionView,
} from "../src/components/agent/LiveSession.tsx";
import { Previews } from "../src/components/agent/Previews.tsx";
import { BUDGET_RUN, FANOUT_RUN, PREVIEW_URL, SESSION_RUN } from "../src/data/demo/wave4.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { addSessionEvent, emptySessionLog, type SessionState } from "../src/model/session.ts";
import { SandboxTab } from "../src/screens/run/SandboxTab.tsx";
import { FakeEventSource } from "./fake-server.ts";
import { manualScheduler, NOW } from "./helpers.ts";
import { renderWithin, textOf } from "./wave4-render.ts";
import { meAs, world } from "./wave4-world.ts";

const demo = (as: string) => {
  const client = createFixtureClient({ team: true, scheduler: manualScheduler() });
  client.setActingAs(as);
  return client;
};

async function sessionAs(as: string, runId = SESSION_RUN) {
  const client = demo(as);
  const run = await client.getRun(runId);
  if (!run) throw new Error(`no ${runId}`);
  return renderWithin(client, () => createElement(LiveSession, { run }));
}

describe("live guidance in the Sandbox tab: steerers only", () => {
  it("the requester, a maintainer and an admin get the guidance form", async () => {
    for (const as of ["u_marco", "u_jun", "u_avery"]) {
      const html = await sessionAs(as);
      expect(html).toContain("data-guidance-form");
      expect(html).toContain('data-send-guidance="next_turn"');
      expect(textOf(html)).toContain("Guide implement now");
    }
  });

  it("a viewer and another requester watch, and are told why they can't guide", async () => {
    for (const as of ["u_sam", "u_priya"]) {
      const html = await sessionAs(as);
      expect(html).not.toContain("data-guidance-form");
      expect(html).toContain("data-no-guidance");
      expect(html).toContain('data-session-state="connecting"');
    }
  });

  it("joins a fanout's running branch, and says guidance goes to every running branch", async () => {
    const html = await sessionAs("u_avery", FANOUT_RUN);
    expect(html).toContain('data-session-state="connecting"');
    expect(html).toContain("data-guidance-form");
    expect(textOf(html)).toContain("Guide implement's running branch now");
    expect(textOf(html)).toContain("every branch of the fanout running now (b3)");
  });

  it("closes the guidance form when the stream ends before run detail refreshes", async () => {
    const { client } = world(meAs("u_marco"));
    const run = await client.getRun(SESSION_RUN);
    if (!run) throw new Error("no session run");
    let state: SessionState = "connecting";
    const close = client.watchSession(run.id, {
      onEvent() {},
      onState: (next) => {
        state = next;
      },
    });
    const render = () =>
      renderWithin(client, () =>
        createElement(LiveSessionPanel, { run, state, log: emptySessionLog() }),
      );
    try {
      const source = FakeEventSource.latest();
      source.open();
      expect(await render()).toContain("data-guidance-form");
      source.events.dispatchEvent(new Event("end"));
      const ended = await render();
      expect(ended).toContain('data-session-state="ended"');
      expect(ended).not.toContain("data-guidance-form");
    } finally {
      close();
    }
  });

  it("says ended, and offers no guidance, when no attempt is running", async () => {
    for (const runId of [BUDGET_RUN]) {
      const html = await sessionAs("u_avery", runId);
      expect(html).toContain('data-session-state="ended"');
      expect(html).not.toContain("data-guidance-form");
      expect(textOf(html)).toContain("No agent attempt is running");
    }
  });

  it("the whole tab renders the session and the preview, and never a frame", async () => {
    const client = demo("u_marco");
    const run = await client.getRun(SESSION_RUN);
    if (!run) throw new Error("no session run");
    const html = await renderWithin(client, () => createElement(SandboxTab, { run }));
    expect(textOf(html)).toContain("Live session");
    expect(textOf(html)).toContain("Preview");
    expect(html).not.toMatch(/<iframe|<frame|<embed|<object/i);
  });
});

describe("the session's lines and its end", () => {
  const lines = [1, 2].reduce(
    (log, seq) =>
      addSessionEvent(log, {
        runId: SESSION_RUN,
        stage: { id: "implement", attempt: 1 },
        leaseId: "L",
        seq,
        at: new Date(NOW).toISOString(),
        event:
          seq === 1
            ? {
                type: "tool.started",
                turn: 1,
                callId: "c",
                name: "Bash",
                input: { command: "pnpm test" },
              }
            : { type: "message.completed", turn: 1, messageId: "m", text: "Tests pass." },
      }),
    emptySessionLog(),
  );

  it("shows each line, and says ended with where the transcript is", () => {
    const live = renderToStaticMarkup(
      createElement(SessionView, { lines: lines.lines, missed: 0, ended: false }),
    );
    expect(textOf(live)).toContain("Bash: pnpm test");
    expect(textOf(live)).toContain("Tests pass.");
    expect(live).not.toContain("data-session-ended");
    const ended = renderToStaticMarkup(
      createElement(SessionView, { lines: lines.lines, missed: 2, ended: true }),
    );
    expect(ended).toContain("data-session-ended");
    expect(textOf(ended)).toContain("2 live events didn't arrive here");
  });

  it("names the branch of each line from a fanout's branch", () => {
    const log = addSessionEvent(emptySessionLog(), {
      runId: FANOUT_RUN,
      stage: { id: "implement", attempt: 1, branch: "b3" },
      leaseId: "L_b3",
      seq: 1,
      at: new Date(NOW).toISOString(),
      event: { type: "message.completed", turn: 1, messageId: "m", text: "Billing moved." },
    });
    const html = renderToStaticMarkup(
      createElement(SessionView, { lines: log.lines, missed: 0, ended: false }),
    );
    expect(html).toContain('data-branch="b3"');
    expect(textOf(html)).toContain("branch b3");
    expect(textOf(html)).toContain("Billing moved.");
  });
});

describe("previews open in a new tab, without an opener or a referrer", () => {
  const preview = (url: string, id = "pv:L:5173"): PreviewView => ({
    previewId: id,
    stage: { id: "implement", attempt: 1 },
    port: 5173,
    url,
    openedAt: new Date(NOW - 60_000).toISOString(),
  });

  it("links each preview with target _blank and rel noopener noreferrer, and no frame", () => {
    const html = renderToStaticMarkup(
      createElement(Previews, { previews: [preview(PREVIEW_URL)], running: true, now: NOW }),
    );
    const a = /<a [^>]*data-preview-link[^>]*>/.exec(html)?.[0] ?? "";
    expect(a).toContain(`href="${PREVIEW_URL}"`);
    expect(a).toContain('target="_blank"');
    expect(a).toContain('rel="noopener noreferrer"');
    expect(html).not.toMatch(/<iframe|<frame|<embed|<object/i);
  });

  it("never links a URL a browser would run", () => {
    const html = renderToStaticMarkup(
      createElement(Previews, {
        previews: [preview("javascript:alert(1)", "pv:bad")],
        running: true,
        now: NOW,
      }),
    );
    expect(html).not.toContain("javascript:");
    expect(html).toContain("data-no-preview");
  });

  it("says why there is none: no attempt running, or none declared", () => {
    const idle = renderToStaticMarkup(
      createElement(Previews, { previews: [], running: false, now: NOW }),
    );
    expect(textOf(idle)).toContain("a preview lives only while an agent attempt runs");
    const none = renderToStaticMarkup(
      createElement(Previews, { previews: [], running: true, now: NOW }),
    );
    expect(textOf(none)).toContain("declares a preview port");
  });
});

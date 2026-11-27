/**
 * P2-24 in the web app: a run blocked `needs_connection` names the server (`blocked.connection`),
 * says how to connect it (`factory connect <server>`; the web Connect flow is P2-33) and offers a
 * check now (`retry`), and a `queued` run whose attempt waits for its connection check
 * (`checking_connections`) reads as such, with the server's sentence when a check can't run yet.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { validateRef } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BlockedActions } from "../src/components/agent/BlockedActions.tsx";
import { toActionRequest } from "../src/data/actions.ts";
import { ALL_ACTIONS } from "../src/data/client.ts";
import { toInboxItem, toRunDetail, toRunEvent, toRunSummary } from "../src/data/contract-map.ts";
import { createDemoBackend } from "../src/data/demo/backend.ts";
import {
  demoRuns,
  type Log,
  MISSING_CONNECTION,
  OWNER,
  phase2Runs,
} from "../src/data/demo/scenarios.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import {
  blockedActions,
  CONNECTION_RECHECK_S,
  connectionHelp,
  phaseOf,
  runStateLabel,
} from "../src/model/phase.ts";
import { BLOCKED } from "../src/model/states.ts";
import { manualScheduler, NOW } from "./helpers.ts";

const backend = () => {
  const log: Log = { next: 1 };
  return createDemoBackend({
    now: () => NOW,
    log,
    runs: [...demoRuns(NOW, log), ...phase2Runs(NOW, log)],
  });
};
const detail = (id: string) => {
  const d = backend().detail(id, OWNER);
  if (!d) throw new Error(`no ${id}`);
  return d;
};
const valid = (ref: string, doc: unknown) => {
  const r = validateRef(ref, doc);
  if (!r.ok) throw new Error(`${ref}: ${JSON.stringify(r.errors.slice(0, 3))}`);
};

describe("the Phase 2 demo runs", () => {
  it("are valid v1beta1, and only in the team demo", async () => {
    const b = backend();
    for (const id of ["r_a19", "r_a20"]) {
      const d = detail(id);
      valid("run-summary.schema.json", d.run);
      for (const e of d.events) valid("events.schema.json", e);
    }
    for (const i of b.inbox(OWNER)) valid("inbox-item.schema.json", i);
    const solo = await createFixtureClient({ scheduler: manualScheduler() }).listRuns();
    expect(solo.some((r) => r.id === "r_a19" || r.id === "r_a20")).toBe(false);
    const team = await createFixtureClient({ scheduler: manualScheduler(), team: true }).listRuns();
    expect(team.filter((r) => ["r_a18", "r_a19", "r_a20"].includes(r.id))).toHaveLength(3);
  });
});

describe("checking_connections: a queued run whose attempt waits for its connection check", () => {
  it("has a plain label and says why, in the server's words", () => {
    const run = toRunSummary(detail("r_a19").run);
    expect(run.state).toBe("queued");
    expect(runStateLabel(run)).toBe("checking connections");
    const phase = phaseOf(run);
    expect(phase).toMatchObject({ kind: "checking_connections", label: "checking connections" });
    expect(phase?.detail).toBe(
      "The connection check for implement couldn't run (the broker didn't answer); it is tried again until it can.",
    );
  });

  it("leaves every other queued run as it was", () => {
    const run = { ...toRunSummary(detail("r_a19").run), statusReason: "waiting_for_agent_slot" };
    expect(runStateLabel(run)).toBe("queued");
    expect(phaseOf(run)).toBeUndefined();
  });
});

describe("needs_connection: which server, how to connect it, and a check now", () => {
  it("carries blocked.connection from the run, the Inbox item and the live event", () => {
    const d = detail("r_a20");
    expect(toRunDetail(d).blocked).toMatchObject({
      reason: "needs_connection",
      connection: MISSING_CONNECTION,
    });
    const item = backend()
      .inbox(OWNER)
      .find((i) => i.run.id === "r_a20");
    if (!item) throw new Error("no Inbox item for r_a20");
    expect(toInboxItem(item).blocked).toMatchObject({ connection: MISSING_CONNECTION });
    expect(item.actions?.map((a) => a.label)).toEqual(["Check again", "Cancel", "Open"]);
    const block = d.events.findLast(
      (e) => e.type === "run.status_changed" && e.payload.to === "blocked",
    ) as FactoryEvent;
    expect(toRunEvent(block)).toMatchObject({
      type: "run.state_changed",
      blocked: { reason: "needs_connection", connection: MISSING_CONNECTION },
    });
  });

  it("says to run factory connect for that server, and when the engine checks again", () => {
    const run = toRunDetail(detail("r_a20"));
    const help = connectionHelp(run);
    expect(help?.command).toBe("factory connect sentry");
    expect(help?.text).toContain(`every ${CONNECTION_RECHECK_S} seconds`);
    expect(help?.text).toContain("as soon as a connection changes");
    expect(connectionHelp({ blocked: { reason: "gate_failed", ownerId: "", detail: "" } })).toBe(
      undefined,
    );
    expect(BLOCKED.needs_connection.action.label).toBe("Connect, then check");
  });

  it("offers Check again (a retry) and cancel, never guidance or a connect request", () => {
    const run = toRunDetail(detail("r_a20"));
    const actions = blockedActions(run, ALL_ACTIONS);
    expect(actions.map((a) => a.id)).toEqual(["retry", "cancel"]);
    expect(actions[0]?.label).toBe("Check again");
    // `connect` is no RunActionRequest: nothing would be sent
    expect(toActionRequest({ kind: "connect", connection: "sentry" }).ok).toBe(false);
    const markup = renderToStaticMarkup(
      createElement(BlockedActions, {
        reason: "needs_connection",
        label: "needs connection",
        detail: run.blocked?.detail ?? "",
        actions,
        connect: connectionHelp(run),
        onAction: () => {},
      }),
    );
    expect(markup).toContain('data-connect="factory connect sentry"');
    expect(markup).toContain("<code>factory connect sentry</code>");
    expect(markup).toContain(">Check again<");
  });

  it("a retry checks again: the run is queued, checking connections", () => {
    const b = backend();
    expect(b.act("r_a20", { kind: "retry" }, OWNER)).toEqual({ ok: true });
    const run = toRunSummary(b.detail("r_a20", OWNER)?.run as never);
    expect(runStateLabel(run)).toBe("checking connections");
    expect(run.blocked).toBeUndefined();
  });
});

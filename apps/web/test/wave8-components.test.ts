/**
 * The Wave 8 pieces of the agent-run screens, rendered to markup (no DOM, so the same tests run
 * on Node and on Bun): each new run state, a gate failure without "Try again", the answer form
 * for the person asked and the factory's owner, the 10-character reason rule before submit,
 * limits, one transcript per stage attempt, and plan-review line comments.
 */
import type { ApprovalView } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AnswerForm } from "../src/components/agent/AnswerForm.tsx";
import { BlockedActions } from "../src/components/agent/BlockedActions.tsx";
import { DecisionControls } from "../src/components/agent/DecisionControls.tsx";
import { LimitsView } from "../src/components/agent/LimitsView.tsx";
import { PlanHistory } from "../src/components/agent/PlanHistory.tsx";
import { ReasonInput } from "../src/components/agent/ReasonInput.tsx";
import { RunPhaseNote } from "../src/components/agent/RunPhase.tsx";
import { StageTranscripts } from "../src/components/agent/StageTranscripts.tsx";
import { ALL_ACTIONS } from "../src/data/client.ts";
import { toRunDetail } from "../src/data/contract-map.ts";
import { createDemoBackend } from "../src/data/demo/backend.ts";
import { BLOB_HASH } from "../src/data/demo/blobs.ts";
import { OWNER, REQUESTER, SECOND } from "../src/data/demo/scenarios.ts";
import {
  approvalAvailability,
  MIN_REASON,
  mayAnswer,
  planHistory,
  reasonCheck,
} from "../src/model/decisions.ts";
import { limitRows } from "../src/model/limits.ts";
import {
  blockedActions,
  noRetryReason,
  phaseOf,
  retryApplies,
  retryable,
  waivableGates,
} from "../src/model/phase.ts";
import { attemptTranscripts } from "../src/model/transcript.ts";
import type { RunDetail } from "../src/model/types.ts";
import { NOW } from "./helpers.ts";

const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);
const button = (markup: string, label: string): string => {
  const at = markup.indexOf(`>${label}`);
  if (at === -1) throw new Error(`no button "${label}"`);
  return markup.slice(markup.lastIndexOf("<button", at), at);
};

const backend = () => createDemoBackend({ now: () => NOW });
const detail = (id: string, viewer = OWNER): RunDetail => {
  const d = backend().detail(id, viewer);
  if (!d) throw new Error(`no run ${id}`);
  return toRunDetail(d);
};

const phaseHtml = (id: string) => {
  const phase = phaseOf(detail(id));
  if (!phase) throw new Error(`no phase on ${id}`);
  return html(createElement(RunPhaseNote, { phase, now: NOW }));
};

describe("RunPhaseNote: each state Wave 8 added", () => {
  it("stalled: a worker stopped; the attempt runs again when one is free", () => {
    const out = phaseHtml("r_a10");
    expect(out).toContain('data-phase="stalled"');
    expect(out).toContain(">stalled</span>");
    expect(out).toContain("runs the attempt again as soon as a worker is free");
    // The server's own sentence comes with it
    expect(out).toContain("stopped renewing its lease");
  });

  it("merge queued: approved, in the merge queue, can't be canceled, with the pull request", () => {
    const out = phaseHtml("r_a11");
    expect(out).toContain('data-phase="merge_queued"');
    expect(out).toContain(">merge queued</span>");
    expect(out).toContain("in the merge queue: PR #1077");
    expect(out).toContain("It can&#x27;t be canceled now");
    expect(out).toContain('href="https://github.com/acme/web/pull/1077"');
  });

  it("verifying live: which checks are watched, and when the window closes", () => {
    const out = phaseHtml("r_a12");
    expect(out).toContain('data-phase="verifying_live"');
    expect(out).toContain(">verifying live</span>");
    expect(out).toContain("Watching post_merge_ci on the merge commit");
    expect(out).toMatch(/the window closes <time[^>]*>in \d+m<\/time>/);
  });

  it("rolling back: a check failed after the merge; the revert pull request is to review", () => {
    const out = phaseHtml("r_a13");
    expect(out).toContain('data-phase="rolling_back"');
    expect(out).toContain(">rolling back</span>");
    expect(out).toContain("review and merge it on the forge");
    expect(out).toContain('href="https://github.com/acme/web/pull/1081"');
    expect(out).toContain("post_merge_ci failed after the merge");
  });

  it("compact: one line with the server's sentence, for cards and rows", () => {
    const phase = phaseOf(detail("r_a11"));
    if (!phase) throw new Error("no phase");
    const out = html(createElement(RunPhaseNote, { phase, compact: true }));
    expect(out).toContain("sf-phase--compact");
    expect(out).toContain("PR #1077 is in the merge queue");
  });

  it("nothing for every other state", () => {
    for (const id of ["r_a01", "r_a05", "r_a07", "r_a08"])
      expect(phaseOf(detail(id))).toBeUndefined();
  });
});

describe("BlockedActions: no retry on a gate failure (SYS-11, SRV-03)", () => {
  const render = (run: RunDetail) =>
    html(
      createElement(BlockedActions, {
        reason: run.blocked?.reason ?? "",
        label: run.blocked?.reason ?? "",
        detail: run.blocked?.detail ?? "",
        actions: blockedActions(run, ALL_ACTIONS, run.evidence),
        ...(noRetryReason(run) ? { noRetry: noRetryReason(run) } : {}),
        onAction: () => {},
      }),
    );

  it("offers guidance, a waiver and cancel, never Try again, and says why", () => {
    const run = detail("r_a14");
    expect(run.blocked?.reason).toBe("gate_failed");
    const out = render(run);
    expect(out).not.toContain(">Try again");
    expect(out).toContain('data-action="guide"');
    expect(out).toContain('data-action="waive"');
    expect(out).toContain('data-action="cancel"');
    expect(out).toContain("data-no-retry");
    expect(out).toContain("Trying again would fail the same way");
  });

  it("still offers Try again where it applies (a budget block)", () => {
    const out = render(detail("r_a07"));
    expect(out).toContain('data-action="retry"');
    expect(out).toContain(">Try again");
    expect(out).not.toContain("data-no-retry");
  });

  it("offers a waiver only when a failed gate can be waived", () => {
    const run = detail("r_a14");
    expect(waivableGates(run.evidence).map((g) => g.gate)).toContain("fail_to_pass");
    const hardOnly = run.evidence.map((g) => ({ ...g, enforcement: "hard_mandatory" as const }));
    expect(blockedActions(run, ALL_ACTIONS, hardOnly).map((a) => a.id)).toEqual([
      "guide",
      "cancel",
    ]);
  });

  it("a gate failure after the merge does take a retry: it watches the live checks again", () => {
    const run = detail("r_a14");
    const live = {
      ...run,
      stages: run.stages.map((s) =>
        s.kind === "verify_live" ? { ...s, state: "failed" as const } : s,
      ),
    };
    expect(retryApplies(run)).toBe(false);
    expect(retryApplies(live)).toBe(true);
  });

  it("bulk retry leaves out the runs a retry can't help", () => {
    const runs = [detail("r_a07"), detail("r_a14"), detail("r_a05")];
    expect(retryable(runs).map((r) => r.id)).toEqual(["r_a07"]);
  });
});

describe("AnswerForm: the person asked or the factory's owner (SYS-11, SRV-01)", () => {
  const CAN = { actions: new Set(["answer"]) };
  const render = (viewerId: string) => {
    const run = detail("r_a15");
    const q = run.question;
    if (!q) throw new Error("no question");
    return html(
      createElement(AnswerForm, {
        question: q,
        asked: viewerId === REQUESTER.id ? "you" : "Marco Rossi",
        availability: mayAnswer(q, { id: viewerId, ownerId: OWNER.id }, CAN),
        onAnswer: () => {},
      }),
    );
  };

  it("shows the form to the factory's owner on a question asked of the requester", () => {
    const out = render(OWNER.id);
    expect(out).toContain('data-can-answer="true"');
    expect(out).toContain("<textarea");
    expect(out).toContain(">Send answer");
    expect(out).toContain("As the factory&#x27;s owner, you may answer too");
    expect(out).toContain(">Keep the account&#x27;s currency");
  });

  it("shows it to the person asked", () => {
    const out = render(REQUESTER.id);
    expect(out).toContain('data-can-answer="true"');
    expect(out).toContain("<textarea");
  });

  it("shows anyone else the question and why they can't answer, with no form", () => {
    const out = render(SECOND.id);
    expect(out).toContain('data-can-answer="false"');
    expect(out).toContain("You can&#x27;t answer this");
    expect(out).not.toContain("<textarea");
    expect(out).not.toContain(">Send answer");
  });
});

describe("the reason rule: at least 10 characters, shown before submit (SYS-20)", () => {
  it("says the rule and how much is missing as the reason is typed", () => {
    expect(MIN_REASON).toBe(10);
    const empty = html(
      createElement(ReasonInput, { label: "Reason", value: "", onChange: () => {} }),
    );
    expect(empty).toContain("Write at least 10 characters (10 more)");
    expect(empty).toContain('data-reason-ok="false"');
    const short = html(
      createElement(ReasonInput, { label: "Reason", value: "  too short ", onChange: () => {} }),
    );
    expect(short).toContain("(1 more)");
    const enough = html(
      createElement(ReasonInput, { label: "Reason", value: "Known flake", onChange: () => {} }),
    );
    expect(enough).toContain('data-reason-ok="true"');
    expect(reasonCheck("Known flake")).toMatchObject({ enabled: true });
    expect(reasonCheck("   abc    ")).toMatchObject({
      enabled: false,
      count: "3 of 10 characters",
    });
  });

  it("a rejection shows the rule before anything is typed, and can't be sent until met", () => {
    const d = createDemoBackend({ now: () => NOW }).detail("r_a05", OWNER);
    const a = toRunDetail(d as never).approvalViews?.at(-1) as ApprovalView;
    const out = html(
      createElement(DecisionControls, {
        availability: approvalAvailability(a, { decide: true }),
        subject: "this exact version",
        bindsTo: a.bindsTo,
        initial: "reject",
        onDecide: () => {},
      }),
    );
    expect(out).toContain("Write at least 10 characters (10 more)");
    expect(button(out, "Reject and end the run")).toContain("disabled");
  });
});

describe("LimitsView", () => {
  it("shows each limit in words, as a meter, and its state in text", () => {
    const out = html(createElement(LimitsView, { rows: limitRows(detail("r_a07")) }));
    expect(out).toContain('data-limit="cost"');
    expect(out).toContain("$6.02 of $6.00");
    expect(out).toContain('data-limit-state="over"');
    expect(out).toContain(">over</span>");
    expect(out).toContain("<meter");
    expect(out).toContain('data-limit="time"');
    expect(out).toContain('data-limit="retries"');
  });

  it("says so when the server sent no limits", () => {
    expect(html(createElement(LimitsView, { rows: [] }))).toContain("no limits recorded");
  });
});

describe("StageTranscripts: one per stage attempt", () => {
  it("opens the newest attempt with a transcript and loads only that one", () => {
    const run = detail("r_a04");
    const loaded: string[] = [];
    const out = html(
      createElement(StageTranscripts, {
        rows: attemptTranscripts(run.stageTranscripts ?? [], run.stageRuns),
        renderTranscript: (hash: string) => {
          loaded.push(hash);
          return createElement("p", { "data-loaded": hash }, "transcript");
        },
      }),
    );
    expect(loaded).toEqual([BLOB_HASH.transcriptCsv]);
    expect(out).toContain('data-transcript="triage#1"');
    expect(out).toContain('data-transcript="implement#1"');
    expect(out).toContain('data-transcript="implement#2"');
    expect(out).toContain("No transcript yet: it is written when the attempt ends.");
    expect(out).toContain("implement · attempt 2");
  });

  it("says a stalled attempt's worker stopped before writing one", () => {
    const run = detail("r_a10");
    const out = html(
      createElement(StageTranscripts, {
        rows: attemptTranscripts(run.stageTranscripts ?? [], run.stageRuns),
        renderTranscript: () => null,
      }),
    );
    expect(out).toContain("the worker stopped before it could write one");
  });

  it("says so when no attempt recorded one", () => {
    const out = html(createElement(StageTranscripts, { rows: [], renderTranscript: () => null }));
    expect(out).toContain("No agent stage attempt has recorded a transcript yet");
  });
});

describe("PlanHistory: line comments in the plan review's history", () => {
  it("lists every version, newest first, with each decision's line comments and quotes", () => {
    const run = detail("r_a02");
    const history = planHistory(run);
    expect(history.map((v) => `${v.version}:${v.status}`)).toEqual([
      "2:open",
      "1:changes_requested",
    ]);
    const out = html(createElement(PlanHistory, { history, current: history[0]?.plan.hash }));
    expect(out).toContain('data-plan-version="1"');
    expect(out).toContain("(on screen)");
    expect(out).toContain('data-decision="request_changes"');
    expect(out).toContain('data-line-comments="2"');
    expect(out).toContain("line 12");
    expect(out).toContain("line 13");
    expect(out).toContain("<q");
    expect(out).toContain("Keep retrying until the delivery succeeds.");
    expect(out).toContain("Cap the attempts. Six is plenty.");
    // In line order, whatever order they were written in
    expect(out.indexOf("line 12")).toBeLessThan(out.indexOf("line 13"));
  });
});

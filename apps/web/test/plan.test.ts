import { describe, expect, it } from "vitest";
import { BLOB_TEXT } from "../src/data/demo/blobs.ts";
import { estimateFor } from "../src/data/demo/scenarios.ts";
import {
  basisText,
  costRange,
  likelyCost,
  spendAgainst,
  timeRange,
} from "../src/model/estimate.ts";
import { addedLines, diffLines, diffStat } from "../src/model/line-diff.ts";
import { parseInline, parseMarkdown } from "../src/model/markdown.ts";
import { inputLine, parseTranscript } from "../src/model/transcript.ts";
import {
  canEstimate,
  canSubmit,
  currentEstimate,
  draftErrors,
  EMPTY_DRAFT,
  type EstimateState,
  requestKey,
  requestOf,
} from "../src/model/work-item.ts";

describe("markdown, line by line", () => {
  const text = [
    "# Plan: retries",
    "",
    "Some `code`, **bold**, *em* and a [link](https://example.com/a).",
    "1. First",
    "  - nested",
    "> quoted",
    "```ts",
    "const x = `1`;",
    "```",
    "---",
    "",
  ].join("\n");

  it("keeps one row per source line, with 1-based numbers", () => {
    const lines = parseMarkdown(text);
    expect(lines.map((l) => l.line)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(lines.map((l) => l.kind)).toEqual([
      "heading",
      "blank",
      "text",
      "item",
      "item",
      "quote",
      "fence",
      "code",
      "fence",
      "rule",
    ]);
    expect(lines.map((l) => l.source).join("\n")).toBe(text.trimEnd());
    expect(lines[0]).toMatchObject({ level: 1, inline: [{ t: "text", text: "Plan: retries" }] });
    expect(lines[3]).toMatchObject({ marker: "1.", depth: 0 });
    expect(lines[4]).toMatchObject({ marker: "-", depth: 1 });
    // Code is shown as written: nothing inside a fence is formatted
    expect(lines[7]?.inline).toEqual([{ t: "text", text: "const x = `1`;" }]);
  });

  it("reads inline code, emphasis and links", () => {
    expect(parseMarkdown(text)[2]?.inline).toEqual([
      { t: "text", text: "Some " },
      { t: "code", text: "code" },
      { t: "text", text: ", " },
      { t: "strong", text: "bold" },
      { t: "text", text: ", " },
      { t: "em", text: "em" },
      { t: "text", text: " and a " },
      { t: "link", text: "link", href: "https://example.com/a" },
      { t: "text", text: "." },
    ]);
  });

  it("never makes a link out of a script or data URL an agent wrote", () => {
    for (const href of [
      "javascript:alert(1)",
      "data:text/html,x",
      "//evil.example",
      "file:///etc/passwd",
    ]) {
      const parts = parseInline(`[click](${href})`);
      expect(parts.some((p) => p.t === "link")).toBe(false);
      expect(parts[0]).toEqual({ t: "text", text: "click" });
    }
    expect(parseInline("[mail](mailto:a@example.com)")[0]).toMatchObject({ t: "link" });
  });

  it("numbers the demo plan the way its comments refer to it", () => {
    const lines = parseMarkdown(BLOB_TEXT.planWebhookV1.text);
    expect(lines[12]).toMatchObject({ line: 13, kind: "item" });
    expect(lines[12]?.source).toBe("4. Keep retrying until the delivery succeeds.");
    expect(parseMarkdown("")).toEqual([]);
    expect(parseMarkdown("a\r\nb\r\n").map((l) => l.source)).toEqual(["a", "b"]);
  });
});

describe("the diff between two plan versions", () => {
  it("marks added and removed lines with their numbers", () => {
    const ops = diffLines("a\nb\nc\n", "a\nB\nc\nd\n");
    expect(ops).toEqual([
      { kind: "same", text: "a", oldLine: 1, newLine: 1 },
      { kind: "remove", text: "b", oldLine: 2 },
      { kind: "add", text: "B", newLine: 2 },
      { kind: "same", text: "c", oldLine: 3, newLine: 3 },
      { kind: "add", text: "d", newLine: 4 },
    ]);
    expect(diffStat(ops)).toEqual({ added: 2, removed: 1 });
    expect([...addedLines(ops)]).toEqual([2, 4]);
  });

  it("is empty for the same text, and whole for an empty side", () => {
    expect(diffStat(diffLines("x\ny\n", "x\ny\n"))).toEqual({ added: 0, removed: 0 });
    expect(diffLines("", "x\n")).toEqual([{ kind: "add", text: "x", newLine: 1 }]);
    expect(diffLines("x\n", "")).toEqual([{ kind: "remove", text: "x", oldLine: 1 }]);
  });

  it("shows what the revised demo plan changed", () => {
    const ops = diffLines(BLOB_TEXT.planWebhookV1.text, BLOB_TEXT.planWebhookV2.text);
    expect(diffStat(ops)).toEqual({ added: 8, removed: 4 });
    const added = ops.filter((o) => o.kind === "add").map((o) => o.text);
    expect(added).toContain("4. Stop after 6 attempts (about 16 minutes in total).");
    expect(ops.filter((o) => o.kind === "remove").map((o) => o.text)).toContain(
      "4. Keep retrying until the delivery succeeds.",
    );
    // Rebuilding the new text from the ops gives the new text back
    const rebuilt = ops.filter((o) => o.kind !== "remove").map((o) => o.text);
    expect(`${rebuilt.join("\n")}\n`).toBe(BLOB_TEXT.planWebhookV2.text);
  });
});

describe("the estimate, in words", () => {
  const e = estimateFor("medium", "feature");

  it("is a range with its most likely value, never one number alone", () => {
    expect(costRange(e.usd)).toBe("$1.71 to $5.91");
    expect(likelyCost(e.usd)).toBe("$3.11");
    expect(timeRange(e.minutes)).toBe("14 min to 55 min");
    expect(timeRange({ low: 45, expected: 100, high: 180 })).toBe("45 min to 3 h");
  });

  it("says where the numbers come from", () => {
    expect(basisText(e.basis)).toBe("From 14 finished feature runs of this workflow");
    expect(basisText({ kind: "history", runs: 1 })).toBe("From 1 finished run of this workflow");
    expect(basisText({ kind: "prices", note: "Fewer than 5 finished runs." })).toBe(
      "From list prices, not from past runs. Fewer than 5 finished runs.",
    );
  });

  it("compares a run's spend with it", () => {
    expect(spendAgainst(0.5, e)).toMatchObject({ state: "under" });
    expect(spendAgainst(3, e)).toMatchObject({ state: "within" });
    expect(spendAgainst(6.02, e)).toEqual({
      state: "over",
      text: "$6.02 spent: over the estimate's upper end ($5.91)",
    });
  });
});

describe("the New work item form", () => {
  const draft = { ...EMPTY_DRAFT, title: "  Add SSO login  ", labels: "auth, , auth,sso" };
  const ready = (d = draft): EstimateState => ({
    status: "ready",
    forKey: requestKey(d),
    estimate: estimateFor("medium", "feature"),
  });

  it("stands for a trimmed request with empty optional fields left out", () => {
    expect(requestOf(draft)).toEqual({ title: "Add SSO login", labels: ["auth", "sso"] });
    expect(
      requestOf({
        title: "x",
        body: " y ",
        repo: " acme/web ",
        labels: "",
        workflow: "dev.issue-to-pr",
      }),
    ).toEqual({
      title: "x",
      body: "y",
      repo: "acme/web",
      workflow: "dev.issue-to-pr",
    });
  });

  it("needs a title, and a repository written as owner/name", () => {
    expect(draftErrors(EMPTY_DRAFT)).toEqual({ title: "Say what you want done, in one line" });
    expect(draftErrors({ ...draft, repo: "web" })).toEqual({
      repo: "Write the repository as owner/name",
    });
    expect(draftErrors({ ...draft, repo: "acme/web" })).toEqual({});
    expect(canEstimate(EMPTY_DRAFT)).toMatchObject({ enabled: false });
    expect(canEstimate(draft)).toEqual({ enabled: true });
  });

  it("can't be submitted before the estimate for this exact request was shown", () => {
    expect(canSubmit(draft, { status: "none" })).toEqual({
      enabled: false,
      reason: "See the cost estimate first: nothing starts before you do",
    });
    expect(canSubmit(draft, { status: "loading", forKey: requestKey(draft) })).toMatchObject({
      enabled: false,
    });
    expect(canSubmit(draft, ready())).toEqual({ enabled: true });
  });

  it("treats an estimate for an earlier version of the form as no estimate", () => {
    const changed = { ...draft, body: "With Okta, and SCIM too." };
    expect(currentEstimate(changed, ready())).toEqual({ status: "none" });
    expect(canSubmit(changed, ready())).toMatchObject({ enabled: false });
    // Whitespace doesn't change the request, so the estimate still applies
    expect(canSubmit({ ...draft, title: "Add SSO login" }, ready())).toEqual({ enabled: true });
  });

  it("can be submitted when the server has no estimate to give", () => {
    const failed: EstimateState = {
      status: "failed",
      forKey: requestKey(draft),
      error: "no price table",
    };
    expect(canSubmit(draft, failed)).toEqual({ enabled: true });
  });
});

describe("transcripts, by turn", () => {
  it("reads the demo transcript: turns, tool calls, a denied permission, tokens and cost", () => {
    const t = parseTranscript(BLOB_TEXT.transcriptCsv.text);
    expect(t.turns.map((x) => [x.turn, x.status, x.costUsd])).toEqual([
      [1, "completed", 0.61],
      [2, "completed", 0.38],
    ]);
    expect(t).toMatchObject({
      skipped: 0,
      costUsd: 0.99,
      inputTokens: 79_600,
      outputTokens: 5_000,
    });
    const first = t.turns[0];
    expect(first?.model).toBe("claude-sonnet-5-5");
    expect(first?.filesChanged).toEqual(["test/export/csv.test.ts", "src/export/csv.ts"]);
    const tools = first?.steps.filter((s) => s.kind === "tool") ?? [];
    expect(tools.map((s) => (s.kind === "tool" ? `${s.name}:${s.status}` : ""))).toEqual([
      "Grep:ok",
      "Edit:ok",
      "Bash:error",
      "Edit:ok",
    ]);
    expect(tools[0]).toMatchObject({ input: "readRows in src/export" });
    expect(tools[2]).toMatchObject({ input: "bun test test/export/csv.test.ts" });
    expect(first?.steps.find((s) => s.kind === "permission")).toMatchObject({
      decision: "deny",
      reason: "network installs are not on the allowlist",
    });
    expect(t.turns[1]?.resumed).toBe(true);
    expect(t.turns[1]?.result).toMatch(/14 tests pass/);
  });

  it("skips what isn't a harness event instead of trusting it", () => {
    const t = parseTranscript(
      ["not json", '{"hello":1}', '{"seq":1,"turn":1,"type":"turn.started"}', "", "[1,2]"].join(
        "\n",
      ),
    );
    expect(t.skipped).toBe(3);
    expect(t.turns).toEqual([{ turn: 1, status: "running", steps: [], filesChanged: [] }]);
    expect(parseTranscript("").turns).toEqual([]);
    expect(parseTranscript("{ not an array").skipped).toBe(1);
  });

  it("accepts a JSON array, joins message deltas, and closes a tool call a failed turn left open", () => {
    const events = [
      { seq: 3, turn: 1, type: "message.delta", messageId: "m", channel: "text", text: "wor" },
      { seq: 1, turn: 1, type: "turn.started" },
      { seq: 2, turn: 1, type: "message.delta", messageId: "m", channel: "text", text: "Hello " },
      {
        seq: 4,
        turn: 1,
        type: "tool.started",
        callId: "c",
        name: "Bash",
        kind: "command",
        input: { command: "sleep 99" },
      },
      { seq: 5, turn: 1, type: "question.asked", questionId: "q", text: "Which one?" },
      {
        seq: 6,
        turn: 1,
        type: "error",
        error: { code: "budget_exceeded", message: "limit reached" },
      },
      {
        seq: 7,
        turn: 1,
        type: "turn.completed",
        status: "failed",
        usage: { inputTokens: 10, outputTokens: 2 },
        cost: { usd: null, source: "unknown" },
      },
    ];
    const t = parseTranscript(JSON.stringify(events));
    const turn = t.turns[0];
    expect(turn?.status).toBe("failed");
    expect(turn?.costUsd).toBeNull();
    expect(turn?.steps).toEqual([
      { kind: "message", channel: "text", text: "Hello wor" },
      {
        kind: "tool",
        callId: "c",
        name: "Bash",
        toolKind: "command",
        input: "sleep 99",
        status: "cancelled",
      },
      { kind: "question", text: "Which one?" },
      { kind: "error", code: "budget_exceeded", message: "limit reached" },
    ]);
  });

  it("shows a tool's input in one line", () => {
    expect(inputLine({ command: "ls" })).toBe("ls");
    expect(inputLine({ path: "a.ts" })).toBe("a.ts");
    expect(inputLine({ other: 1 })).toBe('{"other":1}');
    expect(inputLine("raw")).toBe("raw");
    expect(inputLine(undefined)).toBe("");
  });
});

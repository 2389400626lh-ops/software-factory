import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { InboxItem as ContractInboxItem, FactoryEvent } from "@agentrail/contracts";
import { validate } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  carriedFromOf,
  flattenEvidence,
  forgeStatusOf,
  isVerifyOnly,
  NARRATED_EVENT_TYPES,
  narrate,
  notRunGates,
  notRunText,
  resolutionOf,
  runIdOf,
  toFanout,
  toGateEvidence,
  toInboxItem,
  toPrincipal,
  toRunDetail,
  toRunEvent,
  toRunSummary,
} from "../src/data/contract-map.ts";
import { bindingOf, quorumStatus } from "../src/model/approval.ts";
import {
  exampleCard,
  exampleDetail,
  exampleEvents,
  exampleInbox,
  exampleRuns,
  VERIFY_ID,
  verifyCard,
  verifyDetail,
  verifyEvents,
  verifyRun,
} from "./contract-fixtures.ts";

const schemaEventTypes = (): string[] => {
  const path = fileURLToPath(
    new URL("../../../schemas/v1beta1/events.schema.json", import.meta.url),
  );
  const schema = JSON.parse(readFileSync(path, "utf8")) as {
    $defs: { EventType: { enum: string[] } };
  };
  return schema.$defs.EventType.enum;
};

const expectValid = (kind: "RunSummary" | "EvidenceCard" | "Event" | "InboxItem", doc: unknown) => {
  const r = validate(kind, doc);
  if (!r.ok) throw new Error(`${kind}: ${JSON.stringify(r.errors.slice(0, 3))}`);
};

describe("contract fixtures", () => {
  it("the verify-only run, its card and its events validate against v1beta1", () => {
    expectValid("RunSummary", verifyRun);
    expectValid("EvidenceCard", verifyCard);
    for (const e of verifyEvents) expectValid("Event", e);
  });

  it("the examples used as API responses validate too", () => {
    for (const r of exampleRuns) expectValid("RunSummary", r);
    expectValid("EvidenceCard", exampleCard);
    for (const i of exampleInbox) expectValid("InboxItem", i);
  });
});

describe("every catalog event is handled", () => {
  it("narrate() lists exactly the schema's event types", () => {
    expect([...NARRATED_EVENT_TYPES].sort()).toEqual(schemaEventTypes().sort());
  });

  it("narrates every event in the example logs, with text and a timeline kind", () => {
    const seen = new Set<string>();
    for (const e of [...exampleEvents, ...verifyEvents]) {
      const n = narrate(e);
      expect(n.text.length).toBeGreaterThan(0);
      seen.add(e.type);
    }
    // The examples cover most of the catalog; the switch's exhaustiveness covers the rest
    expect(seen.size).toBeGreaterThan(40);
  });

  it("finds the run of every run-scoped event", () => {
    for (const e of exampleEvents)
      if (e.stream.startsWith("run:")) expect(runIdOf(e)).toBe(e.stream.slice(4));
  });

  it("turns status changes and gate results into the UI's live events", () => {
    const status = exampleEvents.find(
      (e) => e.type === "run.status_changed" && e.payload.to === "blocked",
    ) as FactoryEvent;
    const mapped = toRunEvent(status);
    expect(mapped.type).toBe("run.state_changed");
    if (mapped.type === "run.state_changed") expect(mapped.blocked?.reason).toBeDefined();
    const gate = toRunEvent(verifyEvents[1] as FactoryEvent);
    expect(gate).toMatchObject({
      type: "gate.result",
      runId: VERIFY_ID,
      card: { gate: "tests", result: "pass", flaky: true, kind: "command" },
    });
  });
});

describe("run summaries", () => {
  it("maps the example run header", () => {
    const r = toRunSummary(exampleRuns[0] as never);
    expect(r).toMatchObject({
      id: "r_8f2c",
      template: { name: "dev.issue-to-pr", version: 7 },
      domain: "software",
      title: "Fix null check in invoice export",
      workItem: { id: "w_482", source: "github.issue_labeled", ref: "#482" },
      state: "awaiting_approval",
      risk: "low",
      requesterId: "bob",
      startedById: "acme-factory-bot",
      gates: { passed: 6, total: 7, advisoryFindings: 1, failing: 0 },
      costUsd: 2.1,
      agentMinutes: 14,
      wallMinutes: 180,
      autonomy: "shadow",
      artifactHash: `sha256:a3f9${"0".repeat(60)}`,
      eligibleApproverIds: ["alice", "carol"],
    });
    expect(r.startedAt).toBe(Date.parse("2026-11-23T09:00:10Z"));
    expect(r.verifyOnly).toBeUndefined();
  });

  it("marks a run with no agent or approval stage as verify-only", () => {
    expect(toRunSummary(verifyRun).verifyOnly).toBe(true);
    expect(toRunSummary(verifyRun).risk).toBeUndefined();
    expect(isVerifyOnly([{ id: "verify", kind: "gate", state: "done" }])).toBe(true);
    expect(isVerifyOnly([])).toBe(false);
    expect(
      isVerifyOnly(
        [
          { id: "implement", kind: "agent", state: "done" },
          { id: "verify", kind: "gate", state: "done" },
        ],
        [],
      ),
    ).toBe(false);
    // A gate pass started for verify_only says so whatever the stages look like
    expect(isVerifyOnly([{ id: "x", kind: "agent", state: "done" }], verifyEvents)).toBe(true);
  });

  it("maps a live fanout onto the candidate table", () => {
    const perf = exampleRuns[1];
    if (!perf?.fanout) throw new Error("example has no fanout");
    const f = toFanout(perf.fanout, Date.parse(perf.createdAt));
    expect(f.width).toBe(6);
    expect(f.generation).toBe(2);
    expect(f.baselineNoisePct).toBe(0.8);
    expect(f.candidates.find((c) => c.id === "b2")).toMatchObject({
      status: "kept",
      speedup: 1.34,
      ci: 0.05,
    });
    expect(f.candidates.find((c) => c.id === "b3")?.status).toBe("disqualified");
  });
});

describe("principals", () => {
  it("treats bots and the system as agents, so they can never approve", () => {
    expect(toPrincipal({ kind: "bot", id: "b" }).kind).toBe("agent");
    expect(toPrincipal({ kind: "system", id: "s" }).kind).toBe("agent");
    expect(toPrincipal({ kind: "user", id: "u", displayName: "Una Ode" })).toEqual({
      id: "u",
      name: "Una Ode",
      kind: "user",
      handle: "una",
    });
  });
});

describe("run detail", () => {
  it("puts the verify-only evidence card's facts on the run", () => {
    const d = toRunDetail(verifyDetail);
    expect(d.verifyOnly).toBe(true);
    expect(d.artifact).toMatchObject({
      type: "git/pull_request",
      label: "PR #921",
      repo: "acme/api",
      pr: { number: 921, headSha: `4be81a0${"0".repeat(33)}` },
      base: { ref: "main" },
      version: 1,
    });
    expect(d.diffStat).toEqual({ files: 2, added: 105, removed: 18 });
    expect(d.files.map((f) => f.status)).toEqual(["modified", "added"]);
    expect(d.verifier).toEqual({ isolation: "container", pool: "laptop" });
    expect(d.evidenceHash).toBe(verifyCard.evidenceHash);
    expect(d.verifiedAt).toBe(Date.parse(verifyCard.verifiedAt as string));
    expect(d.attachments?.map((a) => a.label)).toEqual(["Evidence card on GitHub"]);
    const tests = d.evidence.find((e) => e.gate === "tests");
    expect(tests).toMatchObject({
      result: "pass",
      flaky: true,
      reproduce: "bun run test src/cache",
      evidence: [{ kind: "junit", label: "JUnit report" }],
    });
    expect(d.evidence.find((e) => e.gate === "required_checks")?.cached).toBe(true);
    expect(d.evidence.find((e) => e.gate === "ai_review")?.findings?.[0]).toMatchObject({
      severity: "medium",
      path: "src/cache/lru.ts",
      line: 57,
    });
    expect(d.timeline.map((t) => t.event)).toEqual(verifyEvents.map((e) => e.type));
    expect(d.timeline[0]?.text).toMatch(/verify only/);
    expect(d.policy).toBeUndefined();
  });

  it("maps the example decision view: claims, attempts, quorum and timeline", () => {
    const d = toRunDetail(exampleDetail());
    expect(d.claims).toEqual([
      {
        text: "Root cause: customer is null for deleted accounts; export assumed it was always set.",
      },
    ]);
    expect(d.attempts).toEqual([
      {
        n: 1,
        outcome: "failed_gates",
        summary: "Failed tests (2 failures).",
        failedGates: ["tests"],
        feedbackSent: true,
      },
      { n: 2, outcome: "passed", summary: "Passed all mandatory gates." },
    ]);
    expect(d.policy).toMatchObject({ required: 1, eligible: [] });
    expect(d.gates).toEqual({ passed: 6, total: 7, advisoryFindings: 1, failing: 0 });
    expect(d.timeline.length).toBe(exampleDetail().events.length);
    expect(d.verifyOnly).toBeUndefined();
  });

  it("keeps a pending gate pending, and older versions' results apart", () => {
    const older = {
      ...verifyCard,
      gates: verifyCard.gates.map((g) => ({ ...g, artifactHash: `sha256:${"1".repeat(64)}` })),
    };
    const pending = {
      ...verifyCard,
      gates: [
        {
          ...(verifyCard.gates[1] as (typeof verifyCard.gates)[number]),
          state: "running" as const,
        },
      ],
    };
    const rows = flattenEvidence([pending, verifyCard, older]);
    expect(
      rows.find((r) => r.gate === "tests" && r.artifactHash === verifyRun.artifact?.hash)?.result,
    ).toBe("running");
    expect(rows.filter((r) => r.artifactHash === `sha256:${"1".repeat(64)}`).length).toBe(3);
  });
});

describe("approval carry-over over the API (the server decides)", () => {
  const A = `sha256:${"a".repeat(64)}`;
  const B = `sha256:${"b".repeat(64)}`;
  const C = `sha256:${"c".repeat(64)}`;
  const carried = (from: string, to: string, seq: number): FactoryEvent =>
    ({
      id: `coord-a:${seq}`,
      node: "coord-a",
      seq,
      hlc: `00179542440${String(seq).padStart(4, "0")}:0000:coord-a`,
      type: "approval.carried_over",
      typeVersion: 1,
      stream: "run:r_1",
      actor: { kind: "system", component: "approvals" },
      occurredAt: "2026-11-24T10:00:00Z",
      payload: {
        runId: "r_1",
        approvalId: "ap_1",
        from: { name: "change", hash: from },
        to: { name: "change", hash: to },
        patchId: "p1",
      },
    }) as FactoryEvent;

  it("follows the chain of approval.carried_over events back from the current hash", () => {
    expect(carriedFromOf(C, [carried(A, B, 1), carried(B, C, 2)], [])).toEqual([A, B]);
    expect(carriedFromOf(C, [carried(A, B, 1)], [])).toEqual([]);
  });

  it("counts a decision the server still counts (stale: false) on another hash", () => {
    const approvals = [
      {
        by: { kind: "user" as const, id: "u" },
        decision: "approve" as const,
        at: "2026-11-24T09:00:00Z",
        hash: A,
        stale: false,
      },
      {
        by: { kind: "user" as const, id: "v" },
        decision: "approve" as const,
        at: "2026-11-24T09:00:00Z",
        hash: B,
        stale: true,
      },
    ];
    expect(carriedFromOf(C, [], approvals)).toEqual([A]);
  });

  it("a carried approval counts toward the quorum; a stale one doesn't", () => {
    const res = exampleDetail();
    const current = res.run.artifact?.hash as string;
    const old = `sha256:${"9".repeat(64)}`;
    const card = {
      ...exampleCard,
      approvals: [
        {
          by: { kind: "user" as const, id: "alice" },
          decision: "approve" as const,
          at: "2026-11-23T09:30:00Z",
          hash: old,
          stale: false,
        },
      ],
      quorum: { required: 1, received: 1, eligible: [{ kind: "user" as const, id: "alice" }] },
    };
    const d = toRunDetail({
      ...res,
      evidence: [card],
      events: [...res.events, carried(old, current, 999)],
    });
    expect(d.artifact?.carriedFrom).toEqual([old]);
    const a = d.approvals[0];
    if (!a || !d.artifact || !d.policy) throw new Error("mapping lost the approval");
    expect(bindingOf(a, d.artifact)).toBe("carried_over");
    const people = new Map([["alice", { id: "alice", kind: "user" as const }]]);
    expect(quorumStatus(d, d.policy, d.approvals, d.artifact, people).complete).toBe(true);
    const stale = toRunDetail({
      ...res,
      evidence: [
        {
          ...card,
          approvals: [{ ...card.approvals[0], stale: true } as (typeof card.approvals)[number]],
        },
      ],
    });
    expect(bindingOf(stale.approvals[0] as never, stale.artifact as never)).toBe("stale");
  });
});

describe("inbox items", () => {
  const byKind = (kind: ContractInboxItem["kind"]) =>
    toInboxItem(exampleInbox.find((i) => i.kind === kind) as ContractInboxItem);

  it("maps an approval with its quorum and deadline", () => {
    const i = byKind("approval");
    expect(i).toMatchObject({
      id: "inbox_r_8f2c_ap_01",
      section: "approvals",
      runId: "r_8f2c",
      risk: "low",
      artifactHash: `sha256:a3f9${"0".repeat(60)}`,
      quorum: { have: 0, need: 1 },
      assigneeIds: ["alice", "carol"],
      why: "Needs 1 approval from CODEOWNERS of /billing.",
    });
    expect(i.expireAt).toBe(Date.parse("2026-11-30T09:20:00Z"));
  });

  it("maps a stale approval with its interdiff, a question, a gate ask and a blocked run", () => {
    expect(byKind("stale_approval")).toMatchObject({
      section: "stale",
      interdiff: { files: expect.any(Number) },
    });
    expect(byKind("question").question?.text.length).toBeGreaterThan(0);
    expect(byKind("inconclusive")).toMatchObject({
      section: "inconclusive",
      gate: { result: "inconclusive" },
    });
    expect(byKind("override_request").section).toBe("overrides");
    const blocked = byKind("blocked");
    expect(blocked.blocked?.ownerId).toBe(blocked.assigneeIds[0] ?? blocked.blocked?.ownerId);
    expect(byKind("returned").section).toBe("approvals");
  });
});

describe("verify-only runs on real data (P1-14)", () => {
  const hash = `sha256:${"b".repeat(64)}`;
  const base = (seq: number, type: string, payload: Record<string, unknown>): FactoryEvent =>
    ({
      id: `n:${seq}`,
      node: "n",
      seq,
      hlc: `00179540000000${String(seq).padStart(2, "0")}:0000:n`,
      type,
      typeVersion: 1,
      stream: "run:r_v1",
      actor: { kind: "system", component: "verifier" },
      occurredAt: new Date(Date.UTC(2026, 10, 20, 10, seq)).toISOString(),
      payload: { runId: "r_v1", ...payload },
    }) as FactoryEvent;
  const stage = { id: "verify", attempt: 1 };
  const plan = [
    {
      gate: "protected_paths",
      kind: "builtin.protected_paths",
      enforcement: "hard_mandatory",
      tier: "static",
    },
    { gate: "tests", kind: "command", enforcement: "hard_mandatory", tier: "execution" },
    { gate: "ai_review", kind: "llm_judge", enforcement: "advisory", tier: "judge" },
  ];
  const started = (seq: number, withPlan = true) =>
    base(seq, "gate.pass_started", {
      stage,
      passId: `p${seq}`,
      trigger: "verify_only",
      artifactHash: hash,
      gates: plan.map((g) => g.gate),
      ...(withPlan ? { plan } : {}),
    });
  const failed = base(2, "gate.result_recorded", {
    stage,
    passId: "p1",
    gate: "protected_paths",
    kind: "builtin.protected_paths",
    enforcement: "hard_mandatory",
    result: "fail",
    artifactHash: hash,
    definitionDigest: hash,
    cached: false,
    evidence: [],
    fingerprint: "protected_paths:ci",
  });
  const completed = base(3, "gate.pass_completed", {
    stage,
    passId: "p1",
    artifactHash: hash,
    outcome: "failed",
    stoppedAt: "protected_paths",
  });

  it("finds the gates a completed pass did not run, with their tier", () => {
    const notRun = notRunGates([started(1), failed, completed]);
    expect([...notRun.entries()]).toEqual([
      [`tests@${hash}`, { stoppedAt: "protected_paths", tier: "execution" }],
      [`ai_review@${hash}`, { stoppedAt: "protected_paths", tier: "judge" }],
    ]);
    // Still running: nothing is "not run" yet. A new pass on the same version clears the marks.
    expect(notRunGates([started(1), failed]).size).toBe(0);
    expect(notRunGates([started(1), failed, completed, started(4)]).size).toBe(0);
  });

  it("maps a pending row the pass skipped to 'not_run' with the engine's words", () => {
    const row = {
      name: "ai_review",
      kind: "llm_judge",
      enforcement: "advisory",
      state: "pending",
      artifactHash: hash,
    } as const;
    expect(toGateEvidence(row, { stoppedAt: "protected_paths" })).toMatchObject({
      result: "not_run",
      summary: "Not run",
      detail:
        "Not run: the judge runs only once every mandatory gate has passed, and protected_paths did not.",
    });
    expect(
      toGateEvidence(
        { ...row, name: "tests", kind: "command" },
        { stoppedAt: "x", tier: "execution" },
      ).detail,
    ).toBe("Not run: the pass stopped at x.");
    // The server's own reason wins; a done row is never "not run"; without the mark it's pending.
    expect(toGateEvidence({ ...row, detail: "Not run: server says so." }, {}).detail).toBe(
      "Not run: server says so.",
    );
    expect(
      toGateEvidence({ ...row, state: "done", result: "pass" }, { stoppedAt: "x" }).result,
    ).toBe("pass");
    expect(toGateEvidence(row).result).toBe("pending");
    expect(notRunText({}, "command")).toMatch(/without a result/);
  });

  it("says where a verify-only run stands with GitHub", () => {
    expect(forgeStatusOf("awaiting_approval", "gates_satisfied")).toBe(
      "waiting for someone to merge it on GitHub",
    );
    expect(forgeStatusOf("succeeded", "change_merged")).toBe("merged on GitHub");
    expect(forgeStatusOf("rejected", "change_closed")).toBe("closed on GitHub without merging");
    expect(forgeStatusOf("blocked", "gate_failed")).toBeUndefined();
  });

  it("reads change.resolved and change.reverted into the run's resolution", () => {
    const resolved = {
      ...base(5, "change.resolved", {
        resolution: "merged",
        headSha: "a".repeat(40),
        by: { kind: "user", id: "dana", displayName: "Dana" },
        url: "https://github.example/acme/billing/pull/1",
        observedVia: "poll",
      }),
      actor: { kind: "system", component: "pr-poller" },
    } as FactoryEvent;
    const reverted = {
      ...base(6, "change.reverted", { detectedBy: "observer", by: { kind: "user", id: "jun" } }),
      actor: { kind: "system", component: "pr-poller" },
    } as FactoryEvent;
    for (const e of [resolved, reverted]) expect(validate("Event", e).ok, e.type).toBe(true);
    expect(resolutionOf([started(1), resolved])).toEqual({
      kind: "merged",
      at: Date.parse(resolved.occurredAt),
      by: "Dana",
      url: "https://github.example/acme/billing/pull/1",
    });
    expect(resolutionOf([resolved, reverted])?.reverted).toEqual({
      at: Date.parse(reverted.occurredAt),
      by: "jun",
    });
    expect(resolutionOf([started(1)])).toBeUndefined();
  });
});

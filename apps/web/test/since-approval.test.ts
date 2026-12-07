import type { EvidenceCard, FactoryEvent, RunDetailResponse } from "@agentrail/contracts";
import { validate } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { invalidationsOf, toRunDetail, versionsOf } from "../src/data/contract-map.ts";
import { generateFixtures } from "../src/data/fixtures.ts";
import {
  classify,
  commandOf,
  compareFiles,
  compareUrlOf,
  rechecks,
  sinceApproval,
} from "../src/model/since-approval.ts";
import type { GateEvidence, RunDetail } from "../src/model/types.ts";
import { recheckHeadline, SinceApprovalPanel } from "../src/screens/run/SinceApprovalPanel.tsx";
import { exampleCard, exampleDetail } from "./contract-fixtures.ts";
import { NOW } from "./helpers.ts";

const H = (head: string) => `sha256:${head}${"0".repeat(64 - head.length)}`;
const G = (head: string) => `${head}${"0".repeat(40 - head.length)}`;

describe("compareFiles", () => {
  it("sorts differing files first and never calls equal line counts unchanged", () => {
    const out = compareFiles(
      [
        { path: "a.ts", added: 3, removed: 1 },
        { path: "b.ts", added: 2, removed: 0 },
        { path: "gone.ts", added: 1, removed: 0 },
      ],
      [
        { path: "b.ts", added: 2, removed: 0 },
        { path: "a.ts", added: 5, removed: 1 },
        { path: "new.ts", added: 9, removed: 0 },
      ],
    );
    expect(out.map((f) => [f.path, f.change])).toEqual([
      ["a.ts", "changed"],
      ["new.ts", "added"],
      ["gone.ts", "dropped"],
      ["b.ts", "same_counts"],
    ]);
    expect(out[0]).toMatchObject({ before: { added: 3, removed: 1 }, after: { added: 5 } });
  });

  it("compares diff bodies when both versions carry them", () => {
    const same = compareFiles(
      [{ path: "a.ts", added: 1, removed: 0, diff: "+x" }],
      [{ path: "a.ts", added: 1, removed: 0, diff: "+x" }],
    );
    const moved = compareFiles(
      [{ path: "a.ts", added: 1, removed: 0, diff: "+x" }],
      [{ path: "a.ts", added: 1, removed: 0, diff: "+y" }],
    );
    expect(same[0]?.change).toBe("same");
    expect(moved[0]?.change).toBe("changed");
  });
});

describe("classify and the comparison links", () => {
  const v = (head: string, base: string, patchId?: string) => ({
    hash: H(head),
    headSha: G(head),
    base: { ref: "main", sha: G(base) },
    ...(patchId ? { patchId } : {}),
  });

  it("tells new commits from a rebuild on a base that moved", () => {
    expect(classify(v("a1", "b1"), v("a2", "b1"))).toBe("new_commits");
    expect(classify(v("a1", "b1", "p1"), v("a2", "b2", "p2"))).toBe("rebuilt_on_new_base");
    expect(classify(v("a1", "b1"), v("a2", "b2"))).toBe("rebuilt_on_new_base");
    expect(classify(v("a1", "b1", "p1"), v("a2", "b2", "p1"))).toBe("rebased_same_patch");
    expect(classify({ hash: H("a1") }, v("a2", "b2"))).toBe("unknown");
  });

  it("gives git diff on the same base and git range-diff across a moved base", () => {
    expect(commandOf(v("a1", "b1"), v("a2", "b1"))).toBe(`git diff ${G("a1")} ${G("a2")}`);
    expect(commandOf(v("a1", "b1"), v("a2", "b2"))).toBe(
      `git range-diff ${G("b1")}..${G("a1")} ${G("b2")}..${G("a2")}`,
    );
    expect(commandOf({ hash: H("a1") }, v("a2", "b2"))).toBeUndefined();
  });

  it("builds a GitHub compare link only from a GitHub pull request URL", () => {
    expect(compareUrlOf("https://github.com/acme/web/pull/913", "aaa", "bbb")).toBe(
      "https://github.com/acme/web/compare/aaa..bbb",
    );
    expect(compareUrlOf("https://gitlab.com/acme/web/-/merge_requests/3", "a", "b")).toBe(
      undefined,
    );
    expect(compareUrlOf(undefined, "a", "b")).toBeUndefined();
  });
});

describe("rechecks", () => {
  const row = (gate: string, hash: string, rest: Partial<GateEvidence> = {}): GateEvidence => ({
    gate,
    kind: "command",
    enforcement: "hard_mandatory",
    result: "pass",
    summary: "ok",
    artifactHash: hash,
    ...rest,
  });

  it("says how each result on the new version came about", () => {
    const run = {
      evidence: [
        row("tests", "old"),
        row("lint", "old"),
        row("typecheck", "old"),
        row("e2e", "old", { result: "pass" }),
        row("tests", "new", { result: "fail", summary: "2 failed" }),
        row("lint", "new", { cached: true }),
        row("typecheck", "new", { result: "running" }),
        row("secret_scan", "new"),
      ],
    } as unknown as RunDetail;
    const out = rechecks(run, "old", "new");
    expect(out.map((c) => [c.gate, c.before, c.after, c.how])).toEqual([
      ["tests", "pass", "fail", "ran_again"],
      ["lint", "pass", "pass", "reused"],
      ["typecheck", "pass", "running", "waiting"],
      ["secret_scan", undefined, "pass", "new_gate"],
      ["e2e", "pass", "not_run", "missing"],
    ]);
  });
});

describe("sinceApproval on the fixtures", () => {
  const run = () => {
    const r = generateFixtures({ now: NOW }).runs.find((x) => x.id === "r_471b");
    if (!r) throw new Error("fixture r_471b is missing");
    return r;
  };

  it("compares Avery's approved version 1 with version 2, rebuilt on a newer main", () => {
    const s = sinceApproval(run(), "u_avery");
    expect(s).toBeDefined();
    if (!s) return;
    expect(s.mine).toBe(true);
    expect(s.approverIds).toEqual(["u_avery"]);
    expect(s.from.version).toBe(1);
    expect(s.to.version).toBe(2);
    expect(s.change).toBe("rebuilt_on_new_base");
    expect(s.why).toMatch(/^main moved from 5e2d9b1 to .+, and the change was rebuilt on it\./);
    expect(s.files?.map((f) => [f.path, f.change])).toEqual([
      ["webhooks/deliver.ts", "changed"],
      ["webhooks/deliver.test.ts", "same_counts"],
    ]);
    expect(s.differing).toBe(1);
    expect(s.command).toMatch(/^git range-diff 5e2d9b1\w+\.\.a0b1c2d\w+ \w+\.\.\w+$/);
    expect(s.compareUrl).toMatch(/^https:\/\/github\.com\/acme\/api\/compare\/a0b1c2d\w*\.\.\w+$/);
    expect(s.compareIncludesBase).toBe(true);
    expect(s.diff).toContain("full jitter");
    expect(s.checks.length).toBeGreaterThan(0);
    expect(s.checks.every((c) => c.how === "ran_again" && c.before !== undefined)).toBe(true);
  });

  it("renders the approved version beside the current one, the files and the re-run checks", () => {
    const s = sinceApproval(run(), "u_avery");
    if (!s) throw new Error("expected a stale approval");
    const html = renderToStaticMarkup(
      createElement(SinceApprovalPanel, {
        since: s,
        people: new Map([["u_avery", { name: "Avery Lin" }]]),
      }),
    );
    expect(html).toContain("Changed since you approved");
    expect(html).toContain("Avery Lin&#x27;s approval of");
    expect(html).toContain('data-change="rebuilt_on_new_base"');
    expect(html).toContain("1 file differs");
    expect(html).toContain("doesn&#x27;t prove the same content");
    expect(html).toContain("git range-diff ");
    expect(html).toContain("https://github.com/acme/api/compare/");
    expect(html).toContain("also shows the commits the base gained in between");
    expect(html).toContain("Checks on the new version");
    expect(html).toContain(recheckHeadline(s.checks));
    expect(html).not.toContain("not run");
  });

  it("shows another viewer the approval that went stale, as someone else's", () => {
    const s = sinceApproval(run(), "u_priya");
    expect(s?.mine).toBe(false);
    expect(s?.approverIds).toEqual(["u_avery"]);
  });

  it("is absent when no approval went stale", () => {
    const r = run();
    const current = r.artifact?.hash ?? "";
    expect(
      sinceApproval(
        { ...r, approvals: r.approvals.map((a) => ({ ...a, artifactHash: current })) },
        "u_avery",
      ),
    ).toBeUndefined();
    expect(sinceApproval({ ...r, approvals: [] }, "u_avery")).toBeUndefined();
  });
});

describe("over API v0", () => {
  const V1 = H("a3f8");
  const V2 = exampleCard.approving[0]?.hash ?? "";

  /** The example run after a rebuild: version 1 was approved on an older main, then main moved. */
  function rebuilt(): RunDetailResponse {
    const d = exampleDetail();
    const v2: EvidenceCard = {
      ...exampleCard,
      approvals: [
        {
          by: { kind: "user", id: "u_avery" },
          decision: "approve",
          at: "2026-11-23T08:10:00Z",
          hash: V1,
          stale: true,
          channel: "web",
        },
      ],
    };
    const bound = exampleCard.approving[0];
    if (!bound?.git) throw new Error("example card has no git change");
    const v1: EvidenceCard = {
      ...exampleCard,
      approving: [
        {
          ...bound,
          hash: V1,
          version: 1,
          git: { ...bound.git, commit: G("5b1c"), baseCommit: G("80aa") },
        },
        ...exampleCard.approving.slice(1),
      ],
      gates: exampleCard.gates.map((g) => ({ ...g, artifactHash: V1 })),
      files: [
        { path: "billing/export.ts", added: 24, removed: 6, status: "modified" },
        { path: "billing/export.test.ts", added: 7, removed: 0, status: "modified" },
      ],
      diffStat: { files: 2, added: 31, removed: 6 },
      approvals: v2.approvals ?? [],
    };
    for (const card of [v1, v2]) {
      const r = validate("EvidenceCard", card);
      if (!r.ok) throw new Error(JSON.stringify(r.errors.slice(0, 3)));
    }
    const invalidated = {
      id: "coord-a:900",
      seq: 900,
      hlc: "001795455275000:0000:coord-a",
      type: "approval.invalidated",
      typeVersion: 1,
      stream: `run:${d.run.id}`,
      actor: { kind: "system", component: "interpreter" },
      occurredAt: "2026-11-23T09:00:00.000Z",
      payload: {
        runId: d.run.id,
        approvalId: "ap_913",
        cause: "new_artifact_version",
        stale: { name: "change", hash: V1 },
        currentHash: V2,
      },
    } as unknown as FactoryEvent;
    return { ...d, evidence: [v2, v1], events: [...d.events, invalidated] };
  }

  it("maps one version per evidence card, newest first, with commits and files", () => {
    const res = rebuilt();
    const versions = versionsOf(res.evidence, res.artifacts, "change");
    expect(versions.map((v) => [v.hash, v.version, v.headSha, v.base?.sha])).toEqual([
      [V2, 2, G("7c2e1d4"), G("91b0c2f")],
      [V1, 1, G("5b1c"), G("80aa")],
    ]);
    expect(versions[1]?.files?.[0]).toMatchObject({ path: "billing/export.ts", added: 24 });
    expect(invalidationsOf(res.events)).toEqual([
      {
        approvalId: "ap_913",
        cause: "new_artifact_version",
        fromHash: V1,
        toHash: V2,
        at: Date.parse("2026-11-23T09:00:00.000Z"),
      },
    ]);
  });

  it("builds the panel from the server's data alone", () => {
    const detail = toRunDetail(rebuilt());
    expect(detail.interdiff).toBeUndefined();
    const s = sinceApproval(detail, "u_avery");
    expect(s).toBeDefined();
    if (!s) return;
    expect(s.change).toBe("rebuilt_on_new_base");
    expect(s.from.headSha).toBe(G("5b1c"));
    expect(s.to.headSha).toBe(G("7c2e1d4"));
    expect(s.files?.[0]).toMatchObject({ path: "billing/export.ts", change: "changed" });
    expect(s.command).toBe(
      `git range-diff ${G("80aa")}..${G("5b1c")} ${G("91b0c2f")}..${G("7c2e1d4")}`,
    );
    expect(s.compareUrl).toBe(`https://github.com/acme/web/compare/${G("5b1c")}..${G("7c2e1d4")}`);
    expect(s.checks.find((c) => c.gate === "tests")).toMatchObject({
      before: "pass",
      after: "pass",
      how: "ran_again",
      evidence: [{ kind: "junit", label: "JUnit report" }],
    });
  });
});

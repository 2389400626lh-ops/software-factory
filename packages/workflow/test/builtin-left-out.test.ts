/**
 * A built-in workflow the team policy refuses is left out of the compile (P2-F82, ADR-0019).
 *
 * The coordinator compiles the built-in `dev.issue-to-pr` whether or not anything uses it. A team
 * policy that the built-in fails (an Anthropic-only `allow`, while its `ai_review` judge names
 * `openai/*`) used to fail every repository's compile, and the repository can't change a
 * built-in. Now the built-in is left out with a warning, the repository's own workflows compile
 * and run, and a submit or intake source that names the built-in is refused with the reason.
 */
import type { FactoryEvent, TeamPolicySpec } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type CostEstimator,
  compileFactory,
  createCoordinator,
  type FactoryDocument,
  type FloorRaise,
  type LeftOutBuiltin,
  type TeamPolicyView,
  userActor,
} from "../src/index.ts";
import { factoryYaml, loadAgent, owner, runnerYaml, setup } from "./fixture.ts";
import { document, policyOption, policyView } from "./policy-fixture.ts";

/** The harness registry's defaults (`defaultHarnessModel` in @agentrail/agent-stage). */
const registry = (harness: string) =>
  ({ "claude-code": "anthropic/claude-sonnet-5-5", codex: "openai/gpt-6.2" })[harness];

const ANTHROPIC_ONLY: TeamPolicySpec = {
  allow: { providers: ["anthropic"], models: ["anthropic/*"] },
};

/** The repository's own workflow: the built-in, its judge on an Anthropic model. */
const own = (gates: Record<string, unknown> = { ai_review: { model: "anthropic/*" } }) =>
  ({
    file: ".factory/workflows/web.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: "web.issue-to-pr", version: 1 },
      extends: "dev.issue-to-pr@1",
      spec: { gates },
    },
  }) satisfies FactoryDocument;

async function compileUnder(
  spec: TeamPolicySpec,
  docs: FactoryDocument[],
  heard: { raises?: FloorRaise[]; leftOut?: LeftOutBuiltin[] } = {},
) {
  return compileFactory([factoryYaml(), runnerYaml, ...docs], {
    loadAgent,
    teamPolicy: policyView(spec, 1),
    harnessModel: registry,
    onFloor: (r) => heard.raises?.push(r),
    onLeftOut: (l) => heard.leftOut?.push(l),
  });
}

const ESTIMATOR: CostEstimator = {
  estimate: () => ({
    usd: { low: 0, expected: 0, high: 0 },
    minutes: { low: 0, expected: 0, high: 0 },
    basis: { kind: "prices", note: "no prices" },
    byStage: [],
  }),
};

describe("a built-in the team policy refuses is left out (P2-F82)", () => {
  it("compiles the repository's own workflow and leaves dev.issue-to-pr out, saying why", async () => {
    const leftOut: LeftOutBuiltin[] = [];
    const result = await compileUnder(ANTHROPIC_ONLY, [own()], { leftOut });
    if (!result.ok) throw new Error(JSON.stringify(result.error, null, 2));
    expect(result.value.get("web.issue-to-pr")).toBeDefined();
    expect(result.value.get("dev.issue-to-pr")).toBeUndefined();
    expect(result.value.workflows.map((w) => w.pin.name)).toEqual(["web.issue-to-pr"]);
    expect(result.value.leftOut).toEqual(leftOut);
    expect(leftOut).toHaveLength(1);
    const [left] = leftOut;
    expect(left).toMatchObject({
      workflow: "dev.issue-to-pr@1",
      file: "builtin:dev.issue-to-pr@1",
    });
    expect(left?.refusals).toEqual([
      {
        file: "builtin:dev.issue-to-pr@1",
        path: "/spec/gates/ai_review/model",
        code: "team_policy_not_allowed",
        message:
          "gate ai_review: model openai/* isn't allowed by team policy v1 (it allows providers anthropic; models anthropic/*)",
      },
    ]);
    // The warning names the built-in and the policy's rule.
    expect(left?.message).toBe(
      "the built-in workflow dev.issue-to-pr@1 is left out under team policy v1, which refuses it (team_policy_not_allowed: gate ai_review: model openai/* isn't allowed by team policy v1 (it allows providers anthropic; models anthropic/*)); a work item or intake source that names it is refused",
    );
  });

  it("compiles or refuses a workflow that extends the built-in on its own merits", async () => {
    // Its judge still names openai/*: refused, at its own file, and nothing compiles.
    const inherited = await compileUnder(ANTHROPIC_ONLY, [own({})]);
    expect(inherited.ok).toBe(false);
    if (!inherited.ok)
      expect(inherited.error.map((e) => [e.file, e.path, e.code])).toEqual([
        [".factory/workflows/web.yaml", "/spec/gates/ai_review/model", "team_policy_not_allowed"],
      ]);
    // The same under before_effectors: the overlay keeps open_pr with no approval before it.
    const guarded: TeamPolicySpec = {
      floors: { approvals: { before_effectors: ["github.open_pull_request"] } },
    };
    const overlay = await compileUnder(guarded, [own()]);
    expect(overlay.ok).toBe(false);
    if (!overlay.ok)
      expect(new Set(overlay.error.map((e) => [e.file, e.code].join(" ")))).toEqual(
        new Set([".factory/workflows/web.yaml team_policy_approval_before"]),
      );
  });

  it("reports no raise of a built-in it leaves out, and every raise of one it keeps", async () => {
    // The judge is raised in every workflow; only the repository's is compiled.
    const raises: FloorRaise[] = [];
    const leftOut: LeftOutBuiltin[] = [];
    const spec: TeamPolicySpec = {
      ...ANTHROPIC_ONLY,
      floors: { gates: [{ kind: "llm_judge", enforcement: "soft_mandatory" }] },
    };
    const result = await compileUnder(spec, [own()], { raises, leftOut });
    expect(result.ok).toBe(true);
    expect(leftOut.map((l) => l.workflow)).toEqual(["dev.issue-to-pr@1"]);
    expect(raises.map((r) => r.file)).toEqual([".factory/workflows/web.yaml"]);
    // A policy the built-in meets keeps it, with its raises.
    const kept: FloorRaise[] = [];
    const ok = await compileUnder(
      { floors: { gates: [{ kind: "llm_judge", enforcement: "soft_mandatory" }] } },
      [own()],
      { raises: kept },
    );
    expect(ok.ok && ok.value.get("dev.issue-to-pr")).toBeTruthy();
    expect(ok.ok && ok.value.leftOut).toBeUndefined();
    expect(kept.map((r) => r.file).sort()).toEqual([
      ".factory/workflows/web.yaml",
      "builtin:dev.issue-to-pr@1",
    ]);
  });

  it("still fails on a refusal at the repository's own files, which it can fix", async () => {
    // factory.yaml's default harness: the repository's to change, so the compile fails.
    const result = await compileUnder({ allow: { harnesses: ["codex"] } }, [own()]);
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error.map((e) => [e.file, e.path])).toContainEqual([
        ".factory/factory.yaml",
        "/spec/defaults/harness",
      ]);
  });

  it("runs the repository's own workflow on the coordinator, and refuses a submit or an intake source naming the built-in", async () => {
    const t = await setup({ engine: policyOption(), docs: [own()] });
    const set = await t.engine.core.handle({
      key: "policy:1",
      stream: "team_policy",
      actor: userActor(owner),
      body: { type: "set", policy: document(ANTHROPIC_ONLY) } as never,
    });
    if (!set.ok) throw new Error(set.error);
    const leftOut: LeftOutBuiltin[] = [];
    const coordinator = createCoordinator({
      engine: t.engine,
      factory: t.factory,
      estimator: ESTIMATOR,
      scheduler: t.scheduler,
      compile: (view: TeamPolicyView) =>
        compileFactory([factoryYaml(), runnerYaml, own()], {
          loadAgent,
          teamPolicy: view,
          harnessModel: registry,
          onLeftOut: (l) => leftOut.push(l),
        }),
    });
    // The repository's own workflow starts under the policy, and runs.
    const started = await coordinator.submitWorkItem(
      t.request({ workflow: "web.issue-to-pr", dedupeKey: "own#1" }),
    );
    if (!started.ok) throw new Error(started.error.message);
    await t.drain();
    const events = (await t.events(started.value.runId)) as FactoryEvent[];
    const created = events.find((e) => e.type === "run.created")?.payload as
      | { template: { name: string }; teamPolicy?: { version: number } }
      | undefined;
    expect(created?.template.name).toBe("web.issue-to-pr");
    expect(created?.teamPolicy?.version).toBe(1);
    expect(events.some((e) => e.type === "stage.completed")).toBe(true);
    expect(leftOut.map((l) => l.workflow)).toEqual(["dev.issue-to-pr@1"]);
    const reason = leftOut[0]?.message ?? "";
    // A submit naming the built-in, with or without its version: refused, saying why.
    for (const workflow of ["dev.issue-to-pr", "dev.issue-to-pr@1"]) {
      const named = await coordinator.submitWorkItem(
        t.request({ workflow, dedupeKey: `named#${workflow}` }),
      );
      expect(named).toEqual({
        ok: false,
        error: { code: "team_policy_refused", message: `${workflow}: ${reason}` },
      });
    }
    // factory.yaml's intake source for github.issue names the built-in: refused the same way.
    const viaIntake = await coordinator.submitWorkItem(t.request({ dedupeKey: "intake#1" }));
    expect(viaIntake).toEqual({
      ok: false,
      error: { code: "team_policy_refused", message: `dev.issue-to-pr: ${reason}` },
    });
    expect(reason).toContain("gate ai_review: model openai/*");
    // A workflow that isn't there at all is still unknown.
    expect(
      await coordinator.submitWorkItem(t.request({ workflow: "nope", dedupeKey: "nope#1" })),
    ).toMatchObject({ ok: false, error: { code: "unknown_workflow" } });
  });
});

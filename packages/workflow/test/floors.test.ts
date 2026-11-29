import type { TeamPolicySpec } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  applyOverlay,
  type CompileError,
  compileFactory,
  type FactoryDocument,
  type FloorRaise,
  modelAllowed,
  selectorWithin,
} from "../src/index.ts";
import { compileWith, factoryYaml, loadAgent, runnerYaml } from "./fixture.ts";
import { policyView } from "./policy-fixture.ts";

/**
 * Team policy floors at compile (ADR-0019 §4, P2-40a): what has an order is raised and recorded,
 * what doesn't is refused at its place, and a pin is written into the config.
 */

const wf = (file: string, data: Record<string, unknown>): FactoryDocument => ({
  file,
  data: { apiVersion: "factory/v1beta1", kind: "WorkflowTemplate", ...data },
});

/** A workflow extending the built-in one, with the given spec patch. */
const overlay = (spec: Record<string, unknown> = {}) =>
  wf(".factory/workflows/web.yaml", {
    metadata: { name: "web.issue-to-pr", version: 1 },
    extends: "dev.issue-to-pr@1",
    spec,
  });

async function compileUnder(
  spec: TeamPolicySpec,
  docs: FactoryDocument[] = [],
  extra: {
    factory?: FactoryDocument;
    version?: number;
    harnessModel?: (harness: string) => string | undefined;
  } = {},
) {
  const raises: FloorRaise[] = [];
  const result = await compileFactory([extra.factory ?? factoryYaml(), runnerYaml, ...docs], {
    loadAgent,
    teamPolicy: policyView(spec, extra.version),
    onFloor: (r) => raises.push(r),
    ...(extra.harnessModel === undefined ? {} : { harnessModel: extra.harnessModel }),
  });
  return { result, raises };
}

async function compiledUnder(spec: TeamPolicySpec, docs: FactoryDocument[] = []) {
  const { result, raises } = await compileUnder(spec, docs);
  if (!result.ok) throw new Error(JSON.stringify(result.error, null, 2));
  return { factory: result.value, raises };
}

const refusals = (errors: CompileError[]) =>
  errors.filter((e) => e.code.startsWith("team_policy_"));

/**
 * What the policy refuses in the built-in workflow, which compile leaves out instead of failing
 * on (P2-F82): the factory compiles without it, and its refusals are on `leftOut`.
 */
function builtinRefusals(result: Awaited<ReturnType<typeof compileUnder>>["result"]) {
  if (!result.ok) throw new Error(JSON.stringify(result.error, null, 2));
  expect(result.value.get("dev.issue-to-pr")).toBeUndefined();
  expect(result.value.leftOut?.map((l) => l.workflow)).toEqual(["dev.issue-to-pr@1"]);
  return result.value.leftOut?.[0]?.refusals ?? [];
}

describe("the pin", () => {
  it("writes the policy's version, digest and rules into the config, so configDigest covers them", async () => {
    const plain = (await compileWith()).get("dev.issue-to-pr");
    const view = policyView({ floors: { approvals: { min_count: 1 } } });
    const { factory } = await compiledUnder(view.policy?.spec ?? {});
    const pinned = factory.get("dev.issue-to-pr");
    expect(pinned?.teamPolicy).toEqual({ version: 4, digest: view.digest });
    expect(pinned?.policy).toEqual({ floors: { approvals: { min_count: 1 } } });
    expect(pinned?.configDigest).not.toBe(plain?.configDigest);
    // The template pin stays the repository's template.
    expect(pinned?.pin).toEqual(plain?.pin);
  });

  it("changes nothing at version 0 or without a policy", async () => {
    const plain = (await compileWith()).get("dev.issue-to-pr");
    const none = await compileFactory([factoryYaml(), runnerYaml], {
      loadAgent,
      teamPolicy: { version: 0 },
    });
    expect(none.ok && none.value.get("dev.issue-to-pr")?.configDigest).toBe(plain?.configDigest);
    expect(plain?.teamPolicy).toBeUndefined();
    expect(plain?.policy).toBeUndefined();
    expect(plain?.floors).toBeUndefined();
  });

  it("an empty policy pins and raises nothing", async () => {
    const { factory, raises } = await compiledUnder({});
    expect(raises).toEqual([]);
    expect(factory.get("dev.issue-to-pr")?.floors).toBeUndefined();
    expect(factory.get("dev.issue-to-pr")?.teamPolicy?.version).toBe(4);
  });

  it("keeps the repository's budgets for admission", async () => {
    const factory = await compileWith();
    expect(factory.get("dev.issue-to-pr")?.budgets).toBeUndefined();
    const withBudgets = await compileFactory(
      [factoryYaml({ budgets: { daily: { max_cost_usd: 30 } } }), runnerYaml],
      { loadAgent },
    );
    expect(withBudgets.ok && withBudgets.value.get("dev.issue-to-pr")?.budgets).toEqual({
      daily: { max_cost_usd: 30 },
    });
  });
});

describe("gate floors", () => {
  it("raises every gate of the kind wherever it is used, and records each raise", async () => {
    const { factory, raises } = await compiledUnder({
      floors: { gates: [{ kind: "llm_judge", enforcement: "soft_mandatory" }] },
    });
    const w = factory.get("dev.issue-to-pr");
    expect(w?.gates.ai_review?.enforcement).toBe("soft_mandatory");
    expect(w?.definition.spec.gates?.ai_review?.enforcement).toBe("soft_mandatory");
    expect(w?.floors).toEqual([
      {
        floor: "gates.enforcement",
        file: "builtin:dev.issue-to-pr@1",
        path: "/spec/gates/ai_review/enforcement",
        subject: "ai_review",
        from: "advisory",
        to: "soft_mandatory",
        message:
          "gate ai_review (llm_judge) is advisory; team policy v4 raises every llm_judge gate to soft_mandatory",
      },
    ]);
    expect(raises).toEqual(w?.floors);
  });

  it("raises a gate from .factory/gates/ at its own file", async () => {
    const gate: FactoryDocument = {
      file: ".factory/gates/secrets.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "Gate",
        metadata: { name: "secrets" },
        spec: { kind: "builtin.secret_scan", enforcement: "advisory" },
      },
    };
    const { factory } = await compiledUnder(
      { floors: { gates: [{ kind: "builtin.secret_scan", enforcement: "hard_mandatory" }] } },
      [gate, overlay({ stages: [{ id: "implement", gates: { add: ["secrets"] } }] })],
    );
    const raised = factory.get("web.issue-to-pr")?.floors?.find((f) => f.subject === "secrets");
    expect(raised).toMatchObject({
      file: ".factory/gates/secrets.yaml",
      path: "/spec/enforcement",
      from: "advisory",
      to: "hard_mandatory",
    });
  });

  it("never lowers a gate already above the floor", async () => {
    const { factory } = await compiledUnder({
      floors: { gates: [{ kind: "builtin.secret_scan", enforcement: "advisory" }] },
    });
    expect(factory.get("dev.issue-to-pr")?.gates.secret_scan?.enforcement).toBe("hard_mandatory");
    expect(factory.get("dev.issue-to-pr")?.floors).toBeUndefined();
  });

  it("refuses an applied change no gate of a required kind checks first", async () => {
    const { result } = await compileUnder(
      { floors: { gates: [{ kind: "builtin.dedupe", enforcement: "advisory", required: true }] } },
      [],
    );
    // open_pr, mark_ready and merge all apply the change.
    expect(builtinRefusals(result).map((e) => [e.file, e.path, e.code])).toEqual([
      ["builtin:dev.issue-to-pr@1", "/spec/stages/4/id", "team_policy_required_gate"],
      ["builtin:dev.issue-to-pr@1", "/spec/stages/6/id", "team_policy_required_gate"],
      ["builtin:dev.issue-to-pr@1", "/spec/stages/7/id", "team_policy_required_gate"],
    ]);
  });

  it("accepts a required kind in the producing stage or a gate stage with no when, not one with a when", async () => {
    const required = {
      floors: {
        gates: [
          {
            kind: "builtin.secret_scan" as const,
            enforcement: "advisory" as const,
            required: true,
          },
        ],
      },
    };
    expect((await compileUnder(required)).result.ok).toBe(true);
    const dedupe: FactoryDocument = {
      file: ".factory/gates/dedupe.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "Gate",
        metadata: { name: "dedupe" },
        spec: { kind: "builtin.dedupe", enforcement: "advisory" },
      },
    };
    const needsDedupe = {
      floors: {
        gates: [
          { kind: "builtin.dedupe" as const, enforcement: "advisory" as const, required: true },
        ],
      },
    };
    const gateStage = (when?: string) =>
      overlay({
        stages: [
          {
            id: "dedupe_check",
            kind: "gate",
            gates: ["dedupe"],
            input: "change",
            ...(when === undefined ? {} : { when }),
          },
        ],
      });
    // A gate stage appended after the effects doesn't check them first.
    const late = await compileUnder(needsDedupe, [dedupe, gateStage()]);
    expect(late.result.ok).toBe(false);
    // In the producing stage, it does.
    const inStage = await compileUnder(needsDedupe, [
      dedupe,
      overlay({ stages: [{ id: "implement", gates: { add: ["dedupe"] } }] }),
    ]);
    // Only the built-in workflow (which has no dedupe gate) is refused, not the overlay: the
    // built-in is left out, and the overlay compiles.
    expect(new Set(builtinRefusals(inStage.result).map((e) => e.file))).toEqual(
      new Set(["builtin:dev.issue-to-pr@1"]),
    );
    expect(inStage.result.ok && inStage.result.value.get("web.issue-to-pr")).toBeTruthy();
  });
});

describe("approval floors", () => {
  it("adds missing exclusions, and leaves a policy without exclude (all four) alone", async () => {
    const { factory } = await compiledUnder({
      floors: { approvals: { exclude: ["requester", "agent"] } },
    });
    const w = factory.get("dev.issue-to-pr");
    expect(w?.approvals.plan_review?.exclude).toEqual(["agent", "requester"]);
    expect(w?.floors?.map((f) => [f.floor, f.subject, f.path])).toEqual([
      ["approvals.exclude", "plan_review", "/spec/approvals/plan_review/exclude"],
    ]);
    const absent: FactoryDocument = {
      file: ".factory/approvals/any.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "ApprovalPolicy",
        metadata: { name: "any_review" },
        spec: { approvers: { resolver: "codeowners" }, binds_to: "change" },
      },
    };
    const custom = await compiledUnder({ floors: { approvals: { exclude: ["requester"] } } }, [
      absent,
      overlay({ stages: [{ id: "review", policy: "any_review" }] }),
    ]);
    const w2 = custom.factory.get("web.issue-to-pr");
    expect(w2?.approvals.any_review?.exclude).toBeUndefined();
    expect(w2?.floors?.some((f) => f.subject === "any_review")).toBe(false);
  });

  it("patches static approvers and channels and reports individual missing members", () => {
    const base = {
      approvals: { review: { approvers: { static: ["user:alice"] }, channels: ["web"] } },
    };
    const errors: unknown[] = [];
    const effective = applyOverlay(
      base,
      {
        approvals: {
          review: {
            approvers: { static: { remove: ["user:alice", "user:missing"], add: ["user:bob"] } },
            channels: { add: ["slack"] },
            exclude: { remove: ["requester"] },
          },
        },
      },
      (problem) => errors.push(problem),
    );
    expect(effective.approvals).toEqual({
      review: {
        approvers: { static: ["user:bob"] },
        channels: ["web", "slack"],
        exclude: ["run_initiator", "agent", "last_pusher"],
      },
    });
    expect(errors).toEqual([
      expect.objectContaining({
        code: "overlay-remove-missing",
        path: ["spec", "approvals", "review", "approvers", "static", "remove", 1],
      }),
    ]);
  });

  it("restores a team exclusion removed by an approval list patch", async () => {
    const { factory } = await compiledUnder({ floors: { approvals: { exclude: ["agent"] } } }, [
      overlay({
        approvals: {
          plan_review: {
            exclude: { remove: ["agent"], add: ["requester"] },
            decisions: { remove: ["request_changes"] },
          },
        },
      }),
    ]);
    const workflow = factory.get("web.issue-to-pr");
    expect(workflow?.approvals.plan_review).toMatchObject({
      exclude: ["requester", "agent"],
      decisions: ["approve", "reject"],
    });
    expect(workflow?.floors).toContainEqual(
      expect.objectContaining({
        floor: "approvals.exclude",
        subject: "plan_review",
      }),
    );
  });

  it("raises a count to min_count", async () => {
    const { factory } = await compiledUnder({ floors: { approvals: { min_count: 2 } } });
    const w = factory.get("dev.issue-to-pr");
    expect(w?.approvals.review?.count).toBe(2);
    expect(w?.approvals.plan_review?.count).toBe(2);
    expect(w?.approvals.review_high?.count).toBe(2);
    expect(
      w?.floors?.filter((f) => f.floor === "approvals.min_count").map((f) => f.subject),
    ).toEqual(["plan_review", "review"]);
  });

  it("refuses a quorum whose unconditional counts add up to less", async () => {
    const quorum = (second: Record<string, unknown>): FactoryDocument => ({
      file: ".factory/approvals/quorum.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "ApprovalPolicy",
        metadata: { name: "quorum_review" },
        spec: {
          quorum: [
            { name: "owners", approvers: { resolver: "codeowners" }, count: 1 },
            { name: "security", approvers: { resolver: "codeowners" }, count: 1, ...second },
          ],
          binds_to: "change",
        },
      },
    });
    const uses = overlay({ stages: [{ id: "review", policy: "quorum_review" }] });
    const short = await compileUnder({ floors: { approvals: { min_count: 2 } } }, [
      quorum({ when: "true" }),
      uses,
    ]);
    expect(short.result.ok).toBe(false);
    if (!short.result.ok)
      expect(refusals(short.result.error)).toEqual([
        expect.objectContaining({
          file: ".factory/approvals/quorum.yaml",
          path: "/spec/quorum",
          code: "team_policy_min_count",
        }),
      ]);
    const enough = await compileUnder({ floors: { approvals: { min_count: 2 } } }, [
      quorum({}),
      uses,
    ]);
    expect(enough.result.ok).toBe(true);
  });

  it("refuses an effector the policy guards when no approval of what it applies comes first", async () => {
    const guarded = await compileUnder({
      floors: { approvals: { before_effectors: ["github.open_pull_request"] } },
    });
    expect(builtinRefusals(guarded.result)).toEqual([
      {
        file: "builtin:dev.issue-to-pr@1",
        path: "/spec/stages/4/effector",
        code: "team_policy_approval_before",
        message:
          "stage open_pr runs github.open_pull_request, which team policy v4 lets run only after an approval of change with no when; no earlier approval stage binds to it",
      },
    ]);
    // The merge comes after the review, whose templated policy binds to the change either way.
    const merge = await compileUnder({
      floors: { approvals: { before_effectors: ["github.merge_pull_request"] } },
    });
    expect(merge.result.ok).toBe(true);
  });
});

describe("never auto-approved", () => {
  const auto = (scope: Record<string, unknown>) => overlay({ autonomy: { mode: "auto", scope } });

  it("takes the listed tiers out of the autonomy scope", async () => {
    const { factory } = await compiledUnder({ floors: { never_auto: { tiers: ["high"] } } }, [
      auto({ tiers: ["low", "high"] }),
    ]);
    const w = factory.get("web.issue-to-pr");
    expect(w?.definition.spec.autonomy).toMatchObject({ mode: "auto", scope: { tiers: ["low"] } });
    expect(w?.floors?.[0]).toMatchObject({
      floor: "never_auto",
      path: "/spec/autonomy/scope",
      from: { tiers: ["low", "high"] },
      to: { tiers: ["low"] },
    });
  });

  it("turns autonomy off when no tier, or no listed class, is left", async () => {
    const noTier = await compiledUnder({ floors: { never_auto: { tiers: ["low"] } } }, [
      auto({ tiers: ["low"] }),
    ]);
    expect(noTier.factory.get("web.issue-to-pr")?.definition.spec.autonomy?.mode).toBe("approve");
    const noClass = await compiledUnder({ floors: { never_auto: { classes: ["deps"] } } }, [
      auto({ tiers: ["low"], classes: ["deps"] }),
    ]);
    expect(noClass.factory.get("web.issue-to-pr")?.definition.spec.autonomy).toMatchObject({
      mode: "approve",
      scope: { tiers: ["low"], classes: [] },
    });
  });
});

describe("what the policy allows", () => {
  /** The harness registry's defaults (`defaultHarnessModel` in @agentrail/agent-stage). */
  const registry = (harness: string) =>
    ({ "claude-code": "anthropic/claude-sonnet-5-5", codex: "openai/gpt-6.2" })[harness];

  it("refuses the fallback or default harness when it isn't allowed", async () => {
    const { result } = await compileUnder({ allow: { harnesses: ["codex"] } });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // factory.yaml's default, refused once though every workflow uses it.
    expect(refusals(result.error)).toEqual([
      {
        file: ".factory/factory.yaml",
        path: "/spec/defaults/harness",
        code: "team_policy_not_allowed",
        message:
          "factory.yaml's default: harness claude-code isn't allowed by team policy v4 (allowed: codex)",
      },
    ]);
  });

  it("refuses a model a judge names when the policy doesn't allow it", async () => {
    const { result } = await compileUnder(
      { allow: { models: ["anthropic/*"], providers: ["anthropic"] } },
      [],
      { harnessModel: registry },
    );
    expect(builtinRefusals(result).map((e) => [e.path, e.message])).toEqual([
      [
        "/spec/gates/ai_review/model",
        "gate ai_review: model openai/* isn't allowed by team policy v4 (it allows providers anthropic; models anthropic/*)",
      ],
    ]);
  });

  it("allows what is listed, a stage's own value included", async () => {
    const { result } = await compileUnder(
      { allow: { harnesses: ["claude-code", "codex"], models: ["openai/*", "anthropic/*"] } },
      [overlay({ stages: [{ id: "implement", harness: "codex", model: "openai/gpt-6.2" }] })],
      { harnessModel: registry },
    );
    expect(result.ok).toBe(true);
  });

  it("checks the harness's default model where no layer names one (H4)", async () => {
    const { result } = await compileUnder({ allow: { providers: ["openai"] } }, [], {
      harnessModel: registry,
    });
    // Every agent stage runs claude-code's default; the judge names openai/*, which is allowed.
    expect(builtinRefusals(result).map((e) => [e.path, e.message])).toEqual(
      ["triage", "plan", "implement"].map((id, i) => [
        `/spec/stages/${i === 0 ? 0 : i === 1 ? 1 : 3}/id`,
        `stage ${id} names no model, so it runs harness claude-code's default: model anthropic/claude-sonnet-5-5 isn't allowed by team policy v4 (it allows providers openai)`,
      ]),
    );
    // Allowed, the defaults are pinned for the stage start.
    const { result: ok } = await compileUnder(
      { allow: { providers: ["anthropic", "openai"] } },
      [],
      {
        harnessModel: registry,
      },
    );
    expect(ok.ok && ok.value.get("dev.issue-to-pr")?.harnessModels).toEqual({
      "claude-code": "anthropic/claude-sonnet-5-5",
    });
    // A policy that restricts no model pins none: the config is what it was.
    const { result: free } = await compileUnder({ allow: { harnesses: ["claude-code"] } }, [], {
      harnessModel: registry,
    });
    expect(free.ok && free.value.get("dev.issue-to-pr")?.harnessModels).toBeUndefined();
  });

  it("refuses a stage with no model when compile doesn't know its harness's default (H4)", async () => {
    const { result } = await compileUnder({ allow: { models: ["anthropic/*", "openai/*"] } });
    expect(builtinRefusals(result).map((e) => e.message)).toContain(
      "stage triage names no model, and compile doesn't know the default model of harness claude-code: team policy v4 allows only models anthropic/*, openai/*, so it can't run unchecked",
    );
  });

  it("refuses a judge that names no model while the policy restricts models (H4)", async () => {
    const judge: FactoryDocument = {
      file: ".factory/gates/judge.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "Gate",
        metadata: { name: "judge" },
        spec: { kind: "llm_judge", rubric: "rubrics/code.md", enforcement: "advisory" },
      },
    };
    const { result } = await compileUnder(
      { allow: { models: ["anthropic/*", "openai/*"] } },
      [judge, overlay({ stages: [{ id: "implement", gates: { add: ["judge"] } }] })],
      { harnessModel: registry },
    );
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(refusals(result.error).map((e) => [e.file, e.path, e.message])).toEqual([
        [
          ".factory/gates/judge.yaml",
          "/spec",
          "gate judge names no model, so its judge may use any model the judge catalog has; team policy v4 allows only models anthropic/*, openai/*",
        ],
      ]);
  });

  it("leaves a templated profile for the stage start", async () => {
    const docs: FactoryDocument = {
      file: ".factory/profiles/docs.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "TaskProfile",
        metadata: { name: "docs" },
        spec: { context: { budget_tokens: 1000 } },
      },
    };
    const { result } = await compileUnder({ allow: { profiles: ["docs"] } }, [
      docs,
      overlay({ stages: [{ id: "implement", profile: "{{ 'iac' }}" }] }),
    ]);
    expect(result.ok).toBe(true);
  });
});

describe("task profiles", () => {
  const profile = (name: string, match?: string): FactoryDocument => ({
    file: `.factory/profiles/${name}.yaml`,
    data: {
      apiVersion: "factory/v1beta1",
      kind: "TaskProfile",
      metadata: { name },
      spec: { context: { budget_tokens: 1000 }, ...(match === undefined ? {} : { match }) },
    },
  });

  it("keeps only the allowed profiles, and records each one cut", async () => {
    const { factory, raises } = await compiledUnder({ allow: { profiles: ["docs"] } }, [
      profile("docs", "true"),
      profile("iac", "true"),
    ]);
    expect(Object.keys(factory.get("dev.issue-to-pr")?.profiles ?? {})).toEqual(["docs"]);
    expect(raises.map((r) => [r.floor, r.file, r.subject])).toEqual([
      ["allow.profiles", ".factory/profiles/iac.yaml", "iac"],
    ]);
  });

  it("refuses a stage naming a profile the policy doesn't allow", async () => {
    const { result } = await compileUnder({ allow: { profiles: ["docs"] } }, [
      profile("docs"),
      profile("iac"),
      overlay({ stages: [{ id: "implement", profile: "iac" }] }),
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(refusals(result.error).map((e) => [e.file, e.path])).toEqual([
        [".factory/workflows/web.yaml", "/spec/stages/3/profile"],
      ]);
  });

  it("checks a workflow's spec.profiles, policy or not", async () => {
    const unknown = await compileFactory(
      [factoryYaml(), runnerYaml, profile("docs"), overlay({ profiles: ["nope"] })],
      { loadAgent },
    );
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error.map((e) => e.code)).toEqual(["unknown-profile"]);
    const outside = await compileFactory(
      [
        factoryYaml(),
        runnerYaml,
        profile("docs"),
        profile("iac"),
        overlay({ stages: [{ id: "implement", profile: "iac" }], profiles: ["docs"] }),
      ],
      { loadAgent },
    );
    expect(outside.ok).toBe(false);
    if (!outside.ok) expect(outside.error.map((e) => e.code)).toEqual(["profile-not-listed"]);
  });
});

describe("model selectors", () => {
  it("is within a pattern only when every model it can name is", () => {
    expect(selectorWithin("anthropic/*", "anthropic/claude-opus-5-5")).toBe(true);
    expect(selectorWithin("openai/gpt-6.2*", "openai/*")).toBe(false);
    expect(selectorWithin("openai/*", "openai/gpt-6.2*")).toBe(true);
    expect(selectorWithin("*", "x*y")).toBe(true);
    expect(selectorWithin("a*a*", "a*")).toBe(false);
    expect(selectorWithin("openai/gpt-6.2", "openai/gpt-6.2")).toBe(true);
    expect(selectorWithin("openai/gpt-6.2", "openai/gpt-6.2-mini")).toBe(false);
  });

  it("needs the vendor among the providers when they are listed", () => {
    expect(modelAllowed({ providers: ["anthropic"] }, "anthropic/claude-opus-5-5")).toBe(true);
    expect(modelAllowed({ providers: ["anthropic"] }, "openai/gpt-6.2")).toBe(false);
    expect(modelAllowed({ providers: ["anthropic"] }, "sonnet")).toBe(false);
    expect(modelAllowed({ providers: ["anthropic"] }, "*/sonnet")).toBe(false);
    expect(modelAllowed({ models: ["openai/gpt-6.2*"] }, "openai/gpt-6.2-mini")).toBe(true);
    expect(modelAllowed(undefined, "anything")).toBe(true);
  });
});

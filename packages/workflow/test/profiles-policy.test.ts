/**
 * At run time (ADR-0019 §4 and §7, P2-40a): each agent stage's task profile chosen from the
 * eligible set (`stage.started.profileBy`), and the pinned team policy checked again: what it
 * allows when a stage starts, what it never auto-approves, and the effectors it wants approved.
 */
import type { FactoryEvent, TeamPolicySpec } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type CompiledFactory,
  type CompiledWorkflow,
  compileFactory,
  configDigestOf,
  type FactoryDocument,
  type RunConfig,
  simpleApprovalPolicies,
} from "../src/index.ts";
import {
  autoSetupOptions,
  factoryYaml,
  loadAgent,
  reviewer,
  runnerYaml,
  setup,
  vetoesOf,
} from "./fixture.ts";
import { policyView } from "./policy-fixture.ts";

const profile = (name: string, match?: string): FactoryDocument => ({
  file: `.factory/profiles/${name}.yaml`,
  data: {
    apiVersion: "factory/v1beta1",
    kind: "TaskProfile",
    metadata: { name },
    spec: { context: { budget_tokens: 1000 }, ...(match === undefined ? {} : { match }) },
  },
});

const overlay = (spec: Record<string, unknown>): FactoryDocument => ({
  file: ".factory/workflows/web.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "web.issue-to-pr", version: 1 },
    extends: "dev.issue-to-pr@1",
    spec,
  },
});

async function compile(docs: FactoryDocument[], policy?: TeamPolicySpec) {
  const result = await compileFactory([factoryYaml(), runnerYaml, ...docs], {
    loadAgent,
    ...(policy === undefined ? {} : { teamPolicy: policyView(policy) }),
  });
  if (!result.ok) throw new Error(JSON.stringify(result.error, null, 2));
  return result.value;
}

/** A factory whose one workflow's config is `patch`ed after compile (what compile can't make). */
function patched(
  factory: CompiledFactory,
  name: string,
  patch: Partial<RunConfig>,
): CompiledFactory {
  const base = factory.get(name) as CompiledWorkflow;
  const { configDigest: _old, ...config } = { ...base, ...patch };
  const workflow: CompiledWorkflow = { ...config, configDigest: configDigestOf(config) };
  return {
    workflows: [workflow],
    intake: factory.intake,
    get: (n) => (n === name ? workflow : undefined),
  };
}

/** The detail of the run's latest status change. */
const lastDetail = (events: FactoryEvent[]) => {
  const last = events.filter((e) => e.type === "run.status_changed").at(-1);
  return last?.type === "run.status_changed" ? last.payload.detail : undefined;
};

const started = (events: FactoryEvent[]) =>
  events.flatMap((e) =>
    e.type === "stage.started" && e.payload.kind === "agent"
      ? [{ stage: e.payload.stage.id, profile: e.payload.profile, by: e.payload.profileBy }]
      : [],
  );

describe("profile selection (ADR-0019 §7)", () => {
  it("records a named profile and one chosen by its match", async () => {
    const factory = await compile([
      profile("docs"),
      profile("bugfix", "work.class == 'bugfix'"),
      overlay({ stages: [{ id: "triage", profile: "docs" }] }),
    ]);
    const t = await setup({ factory });
    const runId = await t.submit({ workflow: "web.issue-to-pr" });
    await t.drain();
    // Triage names docs; implement names none, and triage classified the work as a bugfix.
    expect(started(await t.events(runId))).toEqual([
      { stage: "triage", profile: "docs", by: "named" },
      { stage: "implement", profile: "bugfix", by: "match" },
    ]);
    const implement = t.executor.requests.find((r) => r.stage.id === "implement");
    expect(implement?.profile?.name).toBe("bugfix");
  });

  it("records each fanout branch's profile and how it was chosen", async () => {
    const fanout: FactoryDocument = {
      file: ".factory/workflows/fanout.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.fanout", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          stages: [
            {
              id: "generate",
              kind: "fanout",
              width: 2,
              select: { strategy: "best_by", by: "diff.lines" },
              stage: {
                kind: "agent",
                agent: "implementer",
                permissions: "workspace_write",
                outputs: ["change"],
              },
            },
          ],
        },
      },
    };
    const factory = await compile([profile("any", "true"), fanout]);
    const t = await setup({ factory, specsFrom: "acme.fanout" });
    const runId = await t.submit({ workflow: "acme.fanout" });
    await t.drain();
    const branches = (await t.events(runId)).flatMap((e) =>
      e.type === "stage.started" && e.payload.stage.branch !== undefined
        ? [[e.payload.stage.branch, e.payload.profile, e.payload.profileBy]]
        : [],
    );
    expect(branches).toEqual([
      ["b1", "any", "match"],
      ["b2", "any", "match"],
    ]);
  });

  it("gives no profile before triage when a match can't be evaluated without the class", async () => {
    const factory = await compile([profile("bugfix", "work.class == 'bugfix'")]);
    const t = await setup({ factory });
    const runId = await t.submit();
    await t.drain();
    expect(started(await t.events(runId))).toEqual([
      { stage: "triage", profile: undefined, by: undefined },
      { stage: "implement", profile: "bugfix", by: "match" },
    ]);
  });

  it("blocks when a match that might have won can't be evaluated once the work is classified", async () => {
    const factory = await compile([
      profile("a_params", "work.params.missing == 'x'"),
      profile("b_bugfix", "work.class == 'bugfix'"),
    ]);
    const t = await setup({ factory });
    const runId = await t.submit();
    await t.drain();
    const v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "blocked", reason: "policy_denied" });
    expect(v.current.kind === "blocked" && v.current.stage?.id).toBe("implement");
  });

  it("chooses only among the workflow's spec.profiles, in its order", async () => {
    const factory = await compile([
      profile("aaa", "true"),
      profile("bbb", "true"),
      profile("ccc", "true"),
      overlay({ profiles: ["ccc", "bbb"] }),
    ]);
    const t = await setup({ factory });
    const runId = await t.submit({ workflow: "web.issue-to-pr" });
    await t.drain();
    expect(started(await t.events(runId)).map((s) => s.profile)).toEqual(["ccc", "ccc"]);
    // Without the list: by name.
    const plain = await setup({ factory });
    const other = await plain.submit();
    await plain.drain();
    expect(started(await plain.events(other)).map((s) => s.profile)).toEqual(["aaa", "aaa"]);
  });

  it("blocks policy_denied on a templated profile outside the eligible set", async () => {
    const factory = await compile(
      [
        profile("docs"),
        profile("iac"),
        overlay({ stages: [{ id: "implement", profile: "{{ 'iac' }}" }] }),
      ],
      { allow: { profiles: ["docs"] } },
    );
    expect(Object.keys(factory.get("web.issue-to-pr")?.profiles ?? {})).toEqual(["docs"]);
    const t = await setup({ factory });
    const runId = await t.submit({ workflow: "web.issue-to-pr" });
    await t.drain();
    const v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "blocked", reason: "policy_denied" });
    expect(lastDetail(await t.events(runId))).toBe(
      "Stage implement's task profile iac isn't defined, or isn't allowed (team policy v4).",
    );
  });
});

describe("the pinned policy at run time (ADR-0019 §4)", () => {
  it("blocks a stage whose harness the pinned policy doesn't allow when it starts", async () => {
    const base = await compile([]);
    const factory = patched(base, "dev.issue-to-pr", {
      teamPolicy: { version: 9, digest: `sha256:${"9".repeat(64)}` },
      policy: { allow: { harnesses: ["codex"] } },
    });
    const t = await setup({ factory });
    const runId = await t.submit();
    await t.drain();
    const v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "blocked", reason: "policy_denied" });
    expect(lastDetail(await t.events(runId))).toBe(
      "Stage triage's harness claude-code isn't allowed by team policy v9 (allowed: codex).",
    );
    expect(started(await t.events(runId))).toEqual([]);
  });

  it("never auto-approves the tiers, classes and paths the policy lists", async () => {
    const auto = overlay({ autonomy: { mode: "auto", scope: { tiers: ["low"] } } });
    const run = async (policy?: TeamPolicySpec) => {
      const base = await compile([auto]);
      const factory =
        policy === undefined
          ? base
          : patched(base, "web.issue-to-pr", {
              teamPolicy: { version: 3, digest: `sha256:${"3".repeat(64)}` },
              policy,
            });
      const t = await setup({
        factory,
        approvals: simpleApprovalPolicies({ autoApprove: true, approvers: [reviewer] }),
        ...autoSetupOptions(),
      });
      const runId = await t.submit({ workflow: "web.issue-to-pr" });
      await t.drain();
      return { t, runId };
    };
    // Without the policy, the review is auto-approved.
    const free = await run();
    expect((await free.t.types(free.runId)).includes("approval.auto_approved")).toBe(true);
    // The change touches src/parser.ts.
    for (const [policy, why] of [
      [{ floors: { never_auto: { paths: ["src/**"] } } }, "a change touching src/parser.ts"],
      [{ floors: { never_auto: { classes: ["bugfix"] } } }, "work of class bugfix"],
      [{ floors: { never_auto: { tiers: ["low"] } } }, "low-risk work"],
    ] as [TeamPolicySpec, string][]) {
      const { t, runId } = await run(policy);
      const v = await t.view(runId);
      expect(v.status, why).toBe("awaiting_approval");
      expect((await t.types(runId)).includes("approval.auto_approved"), why).toBe(false);
      // Veto reasons are logged in the redacted authority snapshot, never shown to approvers.
      expect(vetoesOf(await t.events(runId)).join(" ")).toContain(
        `team policy v3 never auto-approves ${why}`,
      );
      expect(lastDetail(await t.events(runId))).not.toContain("Autonomy would have approved");
      // A person approves it.
      expect((await t.decide(runId, "approve", reviewer)).ok).toBe(true);
    }
  });

  it("blocks an effector the policy guards when no approval of what it applies is satisfied", async () => {
    const base = await compile([]);
    const factory = patched(base, "dev.issue-to-pr", {
      teamPolicy: { version: 2, digest: `sha256:${"2".repeat(64)}` },
      policy: { floors: { approvals: { before_effectors: ["github.open_pull_request"] } } },
    });
    const t = await setup({ factory });
    const runId = await t.submit();
    await t.drain();
    const v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "blocked", reason: "policy_denied" });
    expect(v.current.kind === "blocked" && v.current.stage?.id).toBe("open_pr");
    expect(t.effectors.calls.some((c) => c.effect === "github.open_pull_request")).toBe(false);
  });
});

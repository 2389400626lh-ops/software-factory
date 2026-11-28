/**
 * P2-F76: what a team policy floor checked is exactly what is applied (P2-R1 H1, H2, H3).
 *
 * - H1: a `gate` stage checks its declared input, not the run's newest change, and an effect a
 *   required gate kind guards runs only on a hash a satisfied pass of that kind checked.
 * - H2: an effector the policy wants approved first (`before_effectors`) needs a person's
 *   approval: earned autonomy never satisfies it, and the approval stays open for a person.
 * - H3: `never_auto.paths` reads every git change the approval binds, by hash, not the run's
 *   newest change; a change whose paths can't be read is approved by a person.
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
} from "../src/index.ts";
import { factoryYaml, loadAgent, runnerYaml, setup } from "./fixture.ts";
import { policyView } from "./policy-fixture.ts";

const workflow = (name: string, spec: Record<string, unknown>): FactoryDocument => ({
  file: `.factory/workflows/${name}.yaml`,
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name, version: 1 },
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

const artifactHash = (events: FactoryEvent[], name: string) =>
  events.flatMap((e) =>
    e.type === "artifact.recorded" && e.payload.manifest.name === name
      ? [e.payload.manifest.hash]
      : [],
  );

const lastDetail = (events: FactoryEvent[]) => {
  const last = events.filter((e) => e.type === "run.status_changed").at(-1);
  return last?.type === "run.status_changed" ? last.payload.detail : undefined;
};

// ─── H1 ─────────────────────────────────────────────────────────────────────────────────────

/** Two changes, `a` then `b`; a gate stage checks `a` after both exist, and `a` is applied. */
const twoChanges = workflow("acme.two-changes", {
  artifacts: { a: { type: "git/change" }, b: { type: "git/change" } },
  stages: [
    { id: "make_a", kind: "agent", outputs: ["a"] },
    { id: "make_b", kind: "agent", outputs: ["b"] },
    { id: "check_a", kind: "gate", gates: ["secrets"], input: "a" },
    { id: "ship_a", kind: "effect", effector: "github.open_pull_request", input: "a" },
  ],
  gates: { secrets: { kind: "builtin.secret_scan", enforcement: "hard_mandatory" } },
});

const SECRET_SCAN_REQUIRED: TeamPolicySpec = {
  floors: {
    gates: [{ kind: "builtin.secret_scan", enforcement: "hard_mandatory", required: true }],
  },
};

describe("a required gate checks what is applied (H1)", () => {
  it("compiles the gate stage's declared input as checked, and checks that same change at run time", async () => {
    const factory = await compile([twoChanges], SECRET_SCAN_REQUIRED);
    const t = await setup({ factory, specsFrom: "acme.two-changes" });
    const runId = await t.submit({ workflow: "acme.two-changes" });
    await t.drain();
    const events = await t.events(runId);
    const [a] = artifactHash(events, "a");
    const [b] = artifactHash(events, "b");
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a).not.toBe(b);
    // The gate stage's pass was over `a`, the change it names, though `b` is newer.
    const checked = t.gates.requests.filter((r) => r.stage.id === "check_a");
    expect(checked.map((r) => r.change.hash)).toEqual([a]);
    // And the effect applied that same `a`.
    const shipped = t.effectors.calls.filter((c) => c.stage.id === "ship_a");
    expect(shipped.map((c) => c.change?.hash)).toEqual([a]);
    expect((await t.view(runId)).status).toBe("succeeded");
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("blocks an effect whose applied change no satisfied pass of a required kind checked", async () => {
    // The pinned config requires a dedupe gate that nothing runs: compile would refuse it, so
    // the config is patched, as a config compiled by a version with a looser compile would be.
    const base = await compile([]);
    const factory = patched(base, "dev.issue-to-pr", {
      teamPolicy: { version: 5, digest: `sha256:${"5".repeat(64)}` },
      policy: {
        floors: { gates: [{ kind: "builtin.dedupe", enforcement: "advisory", required: true }] },
      },
    });
    const t = await setup({ factory });
    const runId = await t.submit();
    await t.drain();
    const v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "blocked", reason: "policy_denied" });
    expect(v.current.kind === "blocked" && v.current.stage?.id).toBe("open_pr");
    expect(lastDetail(await t.events(runId))).toContain(
      "Team policy v5 requires a builtin.dedupe gate to pass on the change github.open_pull_request applies (change, sha256:",
    );
    // Only the issue's status comment went out: nothing applied the change.
    expect(t.effectors.calls.map((c) => c.effect)).toEqual(["github.comment"]);
  });
});

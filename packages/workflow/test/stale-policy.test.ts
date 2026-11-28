/**
 * A run pins the team policy it was compiled under (ADR-0019 §3, P2-40a). The coordinator
 * compiles under the engine's policy, again whenever it changes; the start transaction refuses a
 * pin that is no longer the coordinator's (`stale-policy`), undoing itself, so the coordinator
 * compiles again and resubmits under the same key. Condition 4: a policy set between compile and
 * submit makes the submit refuse `stale_policy`, and the retry starts the run under the new one.
 */
import type { FactoryEvent, TeamPolicySpec } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type CostEstimator,
  compileFactory,
  createCoordinator,
  type RunCommand,
  runStream,
  SYSTEM,
  type TeamPolicyView,
  userActor,
} from "../src/index.ts";
import { factoryYaml, loadAgent, owner, runnerYaml, setup } from "./fixture.ts";
import { document, policyOption } from "./policy-fixture.ts";

const docs = [factoryYaml(), runnerYaml];

/** Not asked: the fixture's budget policy doesn't admit, so no submit carries an estimate. */
const ESTIMATOR: CostEstimator = {
  estimate: () => ({
    usd: { low: 0, expected: 0, high: 0 },
    minutes: { low: 0, expected: 0, high: 0 },
    basis: { kind: "prices", note: "no prices" },
    byStage: [],
  }),
};

async function compileUnder(view: TeamPolicyView) {
  return compileFactory(docs, { loadAgent, teamPolicy: view });
}

async function withPolicy() {
  const t = await setup({ engine: policyOption() });
  let keys = 0;
  const setPolicy = async (spec: TeamPolicySpec) => {
    const result = await t.engine.core.handle({
      key: `policy:${++keys}`,
      stream: "team_policy",
      actor: userActor(owner),
      body: { type: "set", policy: document(spec) } as never,
    });
    if (!result.ok) throw new Error(result.error);
  };
  return { t, setPolicy };
}

const created = (events: FactoryEvent[]) =>
  events.flatMap((e) => (e.type === "run.created" ? [e.payload] : []));

describe("the start transaction checks the pin (ADR-0019 condition 4)", () => {
  it("refuses a stale pin, recording nothing, and the retry starts under the new policy", async () => {
    const { t, setPolicy } = await withPolicy();
    await setPolicy({ allow: { harnesses: ["claude-code", "codex"] } });
    let compiles = 0;
    const coordinator = createCoordinator({
      engine: t.engine,
      factory: t.factory,
      estimator: ESTIMATOR,
      scheduler: t.scheduler,
      async compile(view) {
        compiles++;
        const result = await compileUnder(view);
        // Between this compile and the submit, an admin sets the policy again (once).
        if (compiles === 1) await setPolicy({ allow: { harnesses: ["claude-code"] } });
        return result;
      },
    });
    const r = await coordinator.submitWorkItem(t.request());
    if (!r.ok) throw new Error(r.error.message);
    expect(compiles).toBe(2);
    const events = await t.events(r.value.runId);
    // One run, started under the policy that stands now.
    expect(created(events)).toHaveLength(1);
    const view = await t.engine.teamPolicy();
    expect(view?.version).toBe(2);
    expect(created(events)[0]?.teamPolicy).toEqual({ version: 2, digest: view?.digest });
    expect(await t.checkLog()).toMatchObject({ matches: true });
  });

  it("is undone: no receipt, so the same key starts the run once compiled again", async () => {
    const { t, setPolicy } = await withPolicy();
    await setPolicy({});
    const stale = await compileUnder((await t.engine.teamPolicy()) as TeamPolicyView);
    if (!stale.ok) throw new Error("compile");
    await setPolicy({ floors: { approvals: { min_count: 1 } } });
    const config = stale.value.get("dev.issue-to-pr");
    if (!config) throw new Error("no workflow");
    await t.engine.register(config);
    const submit = (c: typeof config): RunCommand => ({
      type: "submit",
      runId: "r_stale",
      workItem: {
        id: "w_stale",
        title: "Stale",
        source: { type: "factory.web" },
        requester: owner,
        domain: "software",
      },
      template: c.pin,
      configDigest: c.configDigest,
      initiator: owner,
    });
    const command = (c: typeof config) => ({
      key: "submit:stale",
      stream: runStream("r_stale"),
      actor: SYSTEM.intake,
      body: submit(c) as never,
    });
    expect(await t.engine.handle(command(config))).toEqual({ ok: false, error: "stale-policy" });
    expect(await t.events("r_stale")).toEqual([]);
    const fresh = await compileUnder((await t.engine.teamPolicy()) as TeamPolicyView);
    const current = fresh.ok ? fresh.value.get("dev.issue-to-pr") : undefined;
    if (!current) throw new Error("no workflow");
    await t.engine.register(current);
    const result = await t.engine.handle(command(current));
    expect(result.ok && result.ids.length).toBeGreaterThan(0);
    expect(created(await t.events("r_stale"))[0]?.teamPolicy?.version).toBe(2);
  });

  it("checks a config compiled under no policy against a policy set since", async () => {
    const { t, setPolicy } = await withPolicy();
    // The fixture's coordinator has no compile: its factory has no pin.
    await setPolicy({});
    const r = await t.coordinator.submitWorkItem(t.request());
    expect(r).toMatchObject({ ok: false, error: { code: "stale_policy" } });
  });

  it("takes no policy in solo mode: nothing to check", async () => {
    const t = await setup();
    expect(await t.engine.teamPolicy()).toBeUndefined();
    const runId = await t.submit();
    expect(created(await t.events(runId))[0]).not.toHaveProperty("teamPolicy");
  });
});

describe("the coordinator compiles under the policy it reads", () => {
  it("compiles again only when the policy changed, and pins each run", async () => {
    const { t, setPolicy } = await withPolicy();
    const seen: number[] = [];
    const coordinator = createCoordinator({
      engine: t.engine,
      factory: t.factory,
      estimator: ESTIMATOR,
      async compile(view) {
        seen.push(view.version);
        return compileUnder(view);
      },
    });
    const submit = async (n: number) => {
      const r = await coordinator.submitWorkItem(t.request({ dedupeKey: `acme/app#${n}` }));
      if (!r.ok) throw new Error(r.error.message);
      return created(await t.events(r.value.runId))[0]?.teamPolicy?.version;
    };
    // Version 0: the factory compiled at start, no pin.
    expect(await submit(1)).toBeUndefined();
    await setPolicy({ floors: { gates: [{ kind: "llm_judge", enforcement: "soft_mandatory" }] } });
    expect(await submit(2)).toBe(1);
    expect(await submit(3)).toBe(1);
    await setPolicy({});
    expect(await submit(4)).toBe(2);
    expect(seen).toEqual([1, 2]);
  });

  it("fails a submit the policy refuses, naming the place", async () => {
    const { t, setPolicy } = await withPolicy();
    await setPolicy({ allow: { harnesses: ["codex"] } });
    const coordinator = createCoordinator({
      engine: t.engine,
      factory: t.factory,
      estimator: ESTIMATOR,
      compile: (view) => compileUnder(view),
    });
    const r = await coordinator.submitWorkItem(t.request());
    expect(r).toMatchObject({ ok: false, error: { code: "team_policy_refused" } });
    if (!r.ok)
      expect(r.error.message).toContain(
        ".factory/factory.yaml /spec/defaults/harness: factory.yaml's default: harness claude-code isn't allowed by team policy v1",
      );
    // The policy is fixed: the next submit compiles again and starts.
    await setPolicy({ allow: { harnesses: ["claude-code"] } });
    expect((await coordinator.submitWorkItem(t.request())).ok).toBe(true);
  });
});

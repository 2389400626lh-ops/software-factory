/**
 * P2-R3d's engine findings (Wave 3c, P2-F58), through the real engine and scheduler with the
 * scripted executor, gates and integrator, on the fixture's fake clock:
 *
 * - M1: a merge's statistics, or `unknown`, are recorded in `fanout.integrated` (`stats`), and
 *   every later decision reads them from the log, never from this process's cache: a coordinator
 *   restarted between the merge and its gates' result, with no way to describe the change,
 *   decides what follows the merge as the first process would have.
 * - M3: a recheck that finds the same server missing under a different grant updates the block's
 *   `connectionScope`, so the run summary and the Inbox name the grant to connect now.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { createProjection } from "@agentrail/server";
import { describe, expect, it } from "vitest";
import {
  type ChangeStats,
  type CompiledFactory,
  type ConnectionPreflight,
  compileFactory,
  type FactoryDocument,
  type GatePassRunner,
  type GitChange,
  type MissingConnection,
  scriptedIntegrator,
  UNKNOWN_CHANGE,
} from "../../src/index.ts";
import { factoryYaml, type Harness, loadAgent, owner, runnerYaml, setup } from "../fixture.ts";

const ofType = <T extends FactoryEvent["type"]>(events: FactoryEvent[], type: T) =>
  events.filter((e): e is Extract<FactoryEvent, { type: T }> => e.type === type);

async function checked(t: Harness) {
  const replay = await t.checkLog();
  expect(replay.differing).toEqual([]);
  expect(replay.matches).toBe(true);
}

// ─── M1 ──────────────────────────────────────────────────────────────────────────────────────

const NAME = "acme.fanout";
const branchStage = {
  kind: "agent",
  agent: "implementer",
  permissions: "workspace_write",
  outputs: ["change"],
};

/** A partitioned fanout whose merge runs its gates again, then a stage guarded on the merge. */
const flow: FactoryDocument = {
  file: ".factory/workflows/fanout.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: NAME, version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        {
          id: "generate",
          kind: "fanout",
          stage: branchStage,
          partitions: [
            { id: "web", paths: ["web/**"] },
            { id: "api", paths: ["api/**"] },
          ],
          gates: ["tests"],
          integrate: {},
        },
        { ...branchStage, id: "summarize", when: "change.files_changed > 0" },
      ],
      gates: { tests: { kind: "command", run: "bun test", enforcement: "hard_mandatory" } },
    },
  },
};

async function fanoutFactory(): Promise<CompiledFactory> {
  const r = await compileFactory([factoryYaml(), runnerYaml, flow], { loadAgent });
  if (!r.ok) throw new Error(JSON.stringify(r.error, null, 2));
  return r.value;
}

const MERGE: ChangeStats = {
  paths: ["web/app.ts", "api/app.ts"],
  linesChanged: 6,
  filesChanged: 2,
};

/** Each branch changes its partition's file; the merge, `merge` (undefined: it can't be read). */
function describeBy(merge: ChangeStats | undefined) {
  return async (git: GitChange): Promise<ChangeStats | undefined> => {
    const branch = /\/(b[1-9][0-9]*)$/.exec(git.ref)?.[1];
    if (branch === undefined) return merge;
    const path = branch === "b1" ? "web/app.ts" : "api/app.ts";
    return { paths: [path], linesChanged: 3, filesChanged: 1 };
  };
}

/**
 * A gate runner that hands the branches' passes to the fixture's scripted gates, and holds the
 * merge's pass until the scheduler stops it: the boundary between the merge and its gates'
 * result, at which the first coordinator stops.
 */
function holdingMergeGates() {
  const state: { inner?: GatePassRunner; merging: boolean } = { merging: false };
  const gates: GatePassRunner = {
    async run(request, signal) {
      if (request.stage.branch !== undefined) {
        if (!state.inner) throw new Error("no gates yet");
        return state.inner.run(request, signal);
      }
      state.merging = true;
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { ok: false, error: { code: "stopped", message: "the coordinator stopped" } };
    },
  };
  return { state, gates };
}

/** Runs a scheduler until `ready` holds (real time, a few seconds at most), then stops it. */
async function runUntil(t: Harness, ready: () => boolean) {
  const stop = new AbortController();
  const running = t.scheduler.run(stop.signal);
  for (let i = 0; i < 2_000 && !ready(); i++) await new Promise((r) => setTimeout(r, 5));
  stop.abort();
  await running;
  if (!ready()) throw new Error("the scheduler never reached the boundary");
}

describe("R3d M1: a merge's statistics are in the log, and later decisions read them there", () => {
  for (const [said, merge, expected] of [
    ["changed files", MERGE, MERGE],
    ["couldn't be read", undefined, UNKNOWN_CHANGE],
  ] as const) {
    it(`records the merge's statistics when they ${said}`, async () => {
      const t = await setup({
        factory: await fanoutFactory(),
        specsFrom: NAME,
        scheduler: { integrator: scriptedIntegrator() },
        engine: { describeChange: describeBy(merge) },
      });
      const runId = await t.submit({ workflow: NAME });
      await t.drain();
      const integrated = ofType(await t.events(runId), "fanout.integrated");
      expect(integrated.map((e) => [e.payload.outcome, e.payload.stats])).toEqual([
        ["merged", expected],
      ]);
      await checked(t);
    });
  }

  it("decides after a restart between the merge and its gates' result as before it, with the change descriptor unavailable", async () => {
    const factory = await fanoutFactory();
    const first = holdingMergeGates();
    const a = await setup({
      factory,
      specsFrom: NAME,
      scheduler: { integrator: scriptedIntegrator(), gates: first.gates },
      engine: { describeChange: describeBy(MERGE) },
    });
    first.state.inner = a.gates;
    const runId = await a.submit({ workflow: NAME });
    await runUntil(a, () => first.state.merging);
    // The boundary: merged, its statistics read, its gates not yet answered.
    const before = await a.view(runId);
    expect(before.status).toBe("verifying");
    expect(ofType(await a.events(runId), "fanout.integrated")[0]?.payload.stats).toEqual(MERGE);
    expect(ofType(await a.events(runId), "gate.pass_completed")).toHaveLength(2);

    // A new coordinator on the same store, with nothing cached, that can't describe the merge.
    const b = await setup({
      factory,
      specsFrom: NAME,
      store: a.store,
      blobs: a.blobs,
      clock: a.clock,
      scheduler: { integrator: scriptedIntegrator() },
      engine: { describeChange: describeBy(undefined) },
    });
    await b.drain();
    const events = await b.events(runId);
    // The merge's gates passed, and the guard read the merge's recorded size: two files.
    expect(ofType(events, "stage.skipped")).toHaveLength(0);
    expect(ofType(events, "stage.started").some((e) => e.payload.stage.id === "summarize")).toBe(
      true,
    );
    const v = await b.view(runId);
    expect(v.status).toBe("succeeded");
    expect(ofType(events, "run.status_changed").some((e) => e.payload.to === "blocked")).toBe(
      false,
    );
    await checked(b);
  });

  it("keeps a merge recorded as unknown unknown after a restart, though the descriptor now answers", async () => {
    const factory = await fanoutFactory();
    const first = holdingMergeGates();
    const a = await setup({
      factory,
      specsFrom: NAME,
      scheduler: { integrator: scriptedIntegrator(), gates: first.gates },
      engine: { describeChange: describeBy(undefined) },
    });
    first.state.inner = a.gates;
    const runId = await a.submit({ workflow: NAME });
    await runUntil(a, () => first.state.merging);
    expect(ofType(await a.events(runId), "fanout.integrated")[0]?.payload.stats).toBe(
      UNKNOWN_CHANGE,
    );
    const b = await setup({
      factory,
      specsFrom: NAME,
      store: a.store,
      blobs: a.blobs,
      clock: a.clock,
      scheduler: { integrator: scriptedIntegrator() },
      engine: { describeChange: describeBy(MERGE) },
    });
    await b.drain();
    // The guard reads what the first decision read: unknown, so the run blocks, as the first
    // coordinator's would have.
    const v = await b.view(runId);
    expect(v.current).toMatchObject({
      kind: "blocked",
      reason: "policy_denied",
      stage: { id: "summarize" },
    });
    await checked(b);
  });
});

// ─── M3 ──────────────────────────────────────────────────────────────────────────────────────

const TRACKER = "https://tracker.example/mcp";

const profile: FactoryDocument = {
  file: ".factory/profiles/tracker.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "TaskProfile",
    metadata: { name: "tracker" },
    spec: {
      match: "true",
      mcp: [{ server: "tracker", tools: ["list_issues"] }],
      context: { budget_tokens: 4000 },
    },
  },
};

/** A broker whose check finds the tracker missing, under the grant `scopes` names, in turn. */
function missingAs(scopes: ("own" | "team")[]): ConnectionPreflight & { checks: number } {
  const broker = {
    checks: 0,
    async check(input: { actor: string }) {
      const scope = scopes[Math.min(broker.checks, scopes.length - 1)] ?? "team";
      broker.checks += 1;
      const m: MissingConnection = {
        resource: TRACKER,
        subject: scope === "own" ? "user:requester" : input.actor,
        scope,
        reason: "needs_connection",
      };
      return { ok: true as const, value: [m] };
    },
  };
  return broker;
}

/** The run summary and the Inbox as the server's projection folds the run's events. */
async function summaryOf(t: Harness, runId: string) {
  const projection = createProjection({ owner, now: () => t.clock.now });
  for (const e of await t.events()) projection.apply(e);
  const run = projection.listRuns().find((r) => r.id === runId);
  const inbox = projection.inbox(owner).filter((i) => JSON.stringify(i).includes(runId));
  return { blocked: run?.blocked, inbox };
}

describe("R3d M3: a recheck of the same missing server updates whose grant it needs", () => {
  for (const [from, to] of [
    ["own", "team"],
    ["team", "own"],
  ] as const) {
    it(`moves the block from ${from} to ${to}, in the run's row and its summary, keeping its deadline`, async () => {
      const broker = missingAs([from, to]);
      const t = await setup({
        docs: [profile],
        engine: {
          preflight: {
            check: broker,
            server: (name) => (name === "tracker" ? { resource: TRACKER } : undefined),
            actor: "bot:acme",
          },
        },
      });
      const runId = await t.submit();
      await t.drain();
      expect(broker.checks).toBe(1);
      const blocked = await t.view(runId);
      expect(blocked.current).toMatchObject({
        kind: "blocked",
        reason: "needs_connection",
        connection: "tracker",
        connectionScope: from,
      });
      expect((await summaryOf(t, runId)).blocked).toMatchObject({
        reason: "needs_connection",
        connection: "tracker",
        connectionScope: from,
      });
      const deadline = blocked.waitTimer ? blocked.timers[blocked.waitTimer]?.fireAt : undefined;
      expect(deadline).toBeDefined();
      // A connection changed: the run checks again, and the same server is missing, now under
      // the other grant (before the block's own recheck, a minute after it).
      t.clock.now += 10_000;
      expect(await t.engine.connectionsChanged()).toBe(1);
      await t.drain();
      expect(broker.checks).toBe(2);
      const after = await t.view(runId);
      expect(after.current).toMatchObject({
        kind: "blocked",
        reason: "needs_connection",
        connection: "tracker",
        connectionScope: to,
      });
      const summary = await summaryOf(t, runId);
      expect(summary.blocked).toMatchObject({
        reason: "needs_connection",
        connection: "tracker",
        connectionScope: to,
      });
      // The block's guidance names the grant to connect now, and its deadline is the first one.
      const wait = after.waitTimer ? after.timers[after.waitTimer]?.fireAt : undefined;
      expect(wait).toBe(deadline);
      const last = ofType(await t.events(runId), "run.status_changed").at(-1)?.payload;
      expect(last).toMatchObject({
        to: "blocked",
        reason: "needs_connection",
        blocked: { connection: "tracker", connectionScope: to },
      });
      expect(last?.waiting?.deadline).toBe(deadline);
      await checked(t);
    });
  }

  it("leaves the block as it is when a recheck finds the same server under the same grant", async () => {
    const broker = missingAs(["own", "own"]);
    const t = await setup({
      docs: [profile],
      engine: {
        preflight: {
          check: broker,
          server: (name) => (name === "tracker" ? { resource: TRACKER } : undefined),
          actor: "bot:acme",
        },
      },
    });
    const runId = await t.submit();
    await t.drain();
    const blocks = async () =>
      ofType(await t.events(runId), "run.status_changed").filter((e) => e.payload.to === "blocked");
    expect(await blocks()).toHaveLength(1);
    t.clock.now += 10_000;
    expect(await t.engine.connectionsChanged()).toBe(1);
    await t.drain();
    expect(broker.checks).toBe(2);
    expect(await blocks()).toHaveLength(1);
    await checked(t);
  });
});

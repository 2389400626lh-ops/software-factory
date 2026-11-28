/**
 * `factory up`'s Wave 4 wiring, part 2 (P2-49), through `startUp` in process:
 *
 * - path reservations (`reserveThrough`): two runs of a partitioned fanout whose partitions
 *   overlap. The second run's branches block `conflict`, naming the paths and the run in the way,
 *   and run once the first run's branches give their paths back;
 * - the context prompt's `pathsFor`: a branch's prompt context names its own partition and
 *   briefs it on the other run's branch holding an overlapping path;
 * - `--preview-ports` given to the dispatcher (`previewsOn`), in solo mode: a preview URL on the
 *   range is recorded, and one on the default range is refused.
 *
 * The forge is in memory over a real bare repository; the harness is the fake one. No agent and
 * no model run.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type HarnessFactory, HEADINGS } from "@agentrail/agent-stage";
import {
  API_ROUTES,
  type FactoryEvent,
  type RunDetailResponse,
  type RunsResponse,
} from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import type { AgentStageRequest } from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeGitProxy } from "../../agent-stage/test/fake-git-proxy.ts";
import { CLAUDE_DOCS, fakeHarness } from "../../agent-stage/test/support.ts";
import { sqliteOpen } from "../../sync/test/support.ts";
import { startUp, type UpStarted } from "../src/up.ts";
import type { UpArgs } from "../src/up-args.ts";
import { memorySecretStore } from "../src/up-secrets.ts";
import { partitionPaths, previewRange } from "../src/up-wave4-wiring.ts";
import { agentForge } from "./agent-forge.ts";

const SLUG = "acme/widget";
const BOT = "acme-factory[bot]";
const OWNER = "tester";

const FACTORY = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - id: issues
        type: github.issue_labeled
        filter: { label: factory, repos: [${SLUG}] }
        workflow: acme.split
  pools:
    dev: { providers: [{ type: local, isolation: direct }], max_concurrent_runs: 4 }
  routing: [{ default: dev }]
  defaults: { runner: default, harness: claude-code }
`;

const RUNNER = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  verify_commands: { test: "true" }
`;

// Every run of it takes the same paths: a second run overlaps the first, branch for branch.
const WORKFLOW = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.split, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  gates:
    tests: { kind: command, run: "{{ runner.verify_commands.test }}", enforcement: hard_mandatory }
  stages:
    - id: generate
      kind: fanout
      partitions:
        - { id: frontend, paths: ["web/**"] }
        - { id: backend, paths: ["api/**"] }
      integrate: { gates: [tests] }
      stage: { kind: agent, agent: implement, permissions: workspace_write, outputs: [change] }
      gates: [tests]
`;

const EDITS: Record<string, string> = {
  b1: "mkdir -p web && printf 'dark\\n' > web/theme.txt",
  b2: "mkdir -p api && printf 'strict\\n' > api/settings.txt",
};

type Seen = { runId: string; branch: string; request: AgentStageRequest; at: number };

async function fixture(dir: string) {
  const forge = await agentForge({ dir, slug: SLUG, bot: BOT, files: { "README.md": "widget\n" } });
  forge.grant(OWNER, "write");
  const harnesses = new Map<string, HarnessFactory>();
  for (const [branch, run] of Object.entries(EDITS)) {
    const { factory } = await fakeHarness({
      dir,
      sessionId: CLAUDE_DOCS,
      turns: [{ prompt: HEADINGS.workItem, stdout: "claude/edit_files.jsonl", run }],
      recordEnv: [],
    });
    harnesses.set(branch, factory);
  }
  for (const [path, yaml] of Object.entries({
    "factory.yaml": FACTORY,
    "runners/default.yaml": RUNNER,
    "workflows/split.yaml": WORKFLOW,
  })) {
    const file = join(dir, ".factory", path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, yaml);
  }
  const proxy = await startFakeGitProxy(forge.bare);
  const warnings: string[] = [];
  /** Every attempt the harness was asked to run, in order, with its request. */
  const seen: Seen[] = [];
  /** Runs whose attempts wait here, before their harness starts, until `release`. */
  const held = new Map<string, { promise: Promise<void>; release: () => void }>();
  let started: UpStarted | undefined;

  async function start(args: Partial<UpArgs> = {}) {
    const result = await startUp(
      {
        port: 0,
        agents: true,
        owner: OWNER,
        webDir: undefined,
        demo: false,
        stateDir: join(dir, ".factory-local"),
        devUnsafeLocalSandbox: true,
        maxAgents: 4,
        ...args,
      },
      {
        cwd: dir,
        serve: serveNode,
        openStore: (path) => openSqlite(sqliteOpen, path),
        out: () => {},
        err: (message) => warnings.push(message.trim()),
        stop: new Promise(() => {}),
        agents: {
          connection: forge.connection,
          bot: {
            login: BOT,
            principal: { kind: "bot", id: BOT },
            git: { name: BOT, email: "bot@example.test" },
          },
          env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "test-token-anthropic" },
          secrets: memorySecretStore(),
          gitProxy: proxy,
          cloneUrl: () => forge.bare,
          harnesses: (request): Record<string, HarnessFactory> => ({
            "claude-code": async (context) => {
              const branch = request.stage.branch ?? "";
              seen.push({ runId: request.runId, branch, request, at: Date.now() });
              const harness = harnesses.get(branch);
              if (!harness) throw new Error(`Unexpected harness request for ${branch}`);
              await held.get(request.runId)?.promise;
              return harness(context);
            },
          }),
          modelFetch: Object.assign(
            async () => {
              throw new Error("Unexpected model call");
            },
            { preconnect: () => {} },
          ),
          transport: async () => {
            throw new Error("Unexpected outbound call");
          },
          verifier: { isolation: "local" },
          intervalMs: 3_600_000,
          pollMs: 25,
          // Short leases: a reservation lapses, and a blocked branch is offered again, in seconds.
          leaseTtlMs: 3_000,
        },
      },
    );
    if (!result.ok) throw new Error(result.message);
    started = result.started;
    if (!started.agents) throw new Error(`Agents did not start: ${warnings.join("\n")}`);
    return started;
  }

  async function read<T>(path: string): Promise<T> {
    if (!started) throw new Error("Factory is stopped");
    await started.source.sync();
    const response = await fetch(started.url + path);
    if (!response.ok) throw new Error(`GET ${path} failed with ${response.status}`);
    return (await response.json()) as T;
  }

  async function until<T>(what: string, look: () => Promise<T | undefined>): Promise<T> {
    const deadline = Date.now() + 45_000;
    for (;;) {
      const got = await look();
      if (got !== undefined) return got;
      if (Date.now() > deadline)
        throw new Error(
          `Timed out waiting for ${what}. Warnings: ${warnings.slice(-6).join("\n")}`,
        );
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  return {
    forge,
    proxy,
    warnings,
    seen,
    start,
    read,
    until,
    get started() {
      return started;
    },
    /** Holds `runId`'s attempts before their harness starts, until the returned function runs. */
    hold(runId: string) {
      let release = () => {};
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      held.set(runId, { promise, release });
      return release;
    },
    /** Opens a labelled issue and scans intake: the new run's id. */
    async admit(title: string) {
      const before = new Set((await read<RunsResponse>(API_ROUTES.runs)).map((r) => r.id));
      forge.issue({ title, body: "Apply the fixture changes.", label: "factory", actor: OWNER });
      await started?.agents?.pollOnce();
      const runs = await read<RunsResponse>(API_ROUTES.runs);
      const fresh = runs.filter((r) => !before.has(r.id));
      if (fresh.length !== 1 || !fresh[0])
        throw new Error(`Expected one new run, got ${fresh.length}: ${warnings.join("\n")}`);
      return fresh[0].id;
    },
    detail: (runId: string) => read<RunDetailResponse>(API_ROUTES.run.replace(":id", runId)),
    async close() {
      const up = started;
      started = undefined;
      await up?.close();
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const dirs: string[] = [];
const fixtures: Fixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    try {
      await f.close();
    } finally {
      await f.proxy.stop();
    }
  }
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function made(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-49-"));
  dirs.push(dir);
  const f = await fixture(dir);
  fixtures.push(f);
  return f;
}

const ofType = (events: FactoryEvent[], type: string) => events.filter((e) => e.type === type);

describe("path reservations through factory up (P2-40b, P2-49)", () => {
  it("blocks a second run's overlapping branches as conflict, naming the paths, and runs them once the first gives them back", async () => {
    const f = await made();
    await f.start();
    const first = await f.admit("First");
    const release = f.hold(first);
    // Both of the first run's branches hold their partitions, inside their harness.
    await f.until("the first run's two branches", async () =>
      f.seen.filter((s) => s.runId === first).length === 2 ? true : undefined,
    );

    const second = await f.admit("Second");
    const blocked = await f.until("the second run blocked", async () => {
      const d = await f.detail(second);
      return d.run.status === "blocked" ? d : undefined;
    });
    expect(blocked.run.blocked).toMatchObject({ reason: "conflict", conflictsWith: first });
    // The summary names the paths of the latest branch to find them taken.
    expect(blocked.run.blocked?.paths?.length).toBeGreaterThan(0);
    for (const path of blocked.run.blocked?.paths ?? [])
      expect(["web/**", "api/**"]).toContain(path);
    const block = blocked.events.find(
      (e): e is Extract<FactoryEvent, { type: "run.status_changed" }> =>
        e.type === "run.status_changed" && e.payload.to === "blocked",
    )?.payload;
    expect(block).toMatchObject({ reason: "conflict", blocked: { conflictsWith: first } });
    expect(block?.blocked?.paths).toEqual(expect.arrayContaining(["web/**"]));
    for (const path of block?.blocked?.paths ?? []) expect(["web/**", "api/**"]).toContain(path);
    // Nothing of the second run reached a harness while the first held its paths.
    expect(f.seen.filter((s) => s.runId === second)).toEqual([]);

    // The context prompt as the scheduler builds it (`pathsFor`): the second run's frontend
    // branch, which holds nothing yet, is briefed on the first run's frontend branch.
    const prompt = f.started?.agents?.contextPrompt;
    expect(prompt).toBeDefined();
    const request = {
      ...(f.seen.find((s) => s.runId === first && s.branch === "b1")?.request as AgentStageRequest),
      runId: second,
      stage: { id: "generate", attempt: 1, branch: "b1" },
    };
    const context = await prompt?.(request);
    expect(context?.briefing).toMatchObject({
      repository: SLUG,
      ownPaths: ["web/**"],
      entries: [
        {
          holder: { kind: "run", runId: first, branch: "b1" },
          paths: ["web/**"],
          overlaps: true,
        },
      ],
    });

    const gaveBack = Date.now();
    release();
    const done = await f.until("the second run's success", async () => {
      const d = await f.detail(second);
      if (d.run.status === "failed" || d.run.status === "canceled")
        throw new Error(`the second run ended ${d.run.status}: ${d.run.detail ?? ""}`);
      return d.run.status === "succeeded" ? d : undefined;
    });
    expect((await f.detail(first)).run.status).toBe("succeeded");
    // Its branches ran only after the first run's gave their paths back.
    const ran = f.seen.filter((s) => s.runId === second);
    expect(ran.map((s) => s.branch).toSorted()).toEqual(["b1", "b2"]);
    for (const s of ran) expect(s.at).toBeGreaterThanOrEqual(gaveBack);
    expect(ofType(done.events, "fanout.integrated")[0]?.payload).toMatchObject({
      outcome: "merged",
    });
    // The paths were taken and given back in the context domain, once each per branch lease.
    const all = await (async () => {
      await f.started?.source.sync();
      const page = await f.started?.source.events({ limit: 1000 });
      return page?.ok ? page.events : [];
    })();
    const reserved = ofType(all, "context.paths_reserved");
    expect(reserved.length).toBeGreaterThanOrEqual(4);
    expect(ofType(all, "context.reservation_released").length).toBe(reserved.length);
  }, 120_000);
});

describe("--preview-ports given to the dispatcher (P2-49)", () => {
  it("takes the range for previewsOn only when it isn't the default", () => {
    expect(previewRange(undefined)).toBeUndefined();
    expect(previewRange("7400-7449")).toBeUndefined();
    expect(previewRange("7460-7469")).toEqual({ first: 7460, last: 7469 });
    expect(previewRange("7460")).toEqual({ first: 7460, last: 7460 });
    expect(previewRange("9000-8000")).toBeUndefined();
  });

  it("records a solo preview on a port of a non-default range, and refuses the default's", async () => {
    const f = await made();
    const up = await f.start({ previewPorts: "7460-7469" });
    const first = await f.admit("Preview");
    const release = f.hold(first);
    const attempt = await f.until("an attempt in its harness", async () =>
      f.seen.find((s) => s.runId === first),
    );
    const scheduler = up.agents?.scheduler;
    if (!scheduler) throw new Error("no scheduler");
    const lease = await f.until("the attempt's lease", async () => {
      const view = await up.agents?.engine.view(first);
      const branch = view?.fanout?.branches.find((b) => b.branch === attempt.branch);
      return branch?.lease ? scheduler.workers.lease(branch.lease.leaseId) : undefined;
    });
    const fence: Fence = lease.fence;
    const service = scheduler.workers;
    const worker = lease.worker;
    const outside = await service.previewOpened?.(worker, fence, {
      port: 3000,
      url: "http://127.0.0.1:7400",
    });
    expect(outside).toMatchObject({ ok: false, error: { code: "invalid_report" } });
    expect(JSON.stringify(outside)).toContain("7460 to 7469");
    const inside = await service.previewOpened?.(worker, fence, {
      port: 3000,
      url: "http://127.0.0.1:7465",
    });
    expect(inside).toMatchObject({ ok: true });
    const d = await f.detail(first);
    expect(d.run.previews?.map((p) => p.url)).toEqual(["http://127.0.0.1:7465"]);
    release();
  }, 120_000);
});

describe("partitionPaths (the context prompt's pathsFor)", () => {
  it("is none for a plain stage and a run it can't read", async () => {
    const paths = partitionPaths({ view: async () => null, config: () => undefined });
    const request = { runId: "r_x", stage: { id: "implement", attempt: 1 } } as AgentStageRequest;
    expect(await paths(request)).toBeUndefined();
    expect(await paths({ ...request, stage: { ...request.stage, branch: "b1" } })).toBeUndefined();
  });
});

/** Synthetic 2d(1) workflows based on packages/workflow/README.md and its dev.issue-to-pr template. */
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
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { expect, it } from "vitest";
import { startFakeGitProxy } from "../../agent-stage/test/fake-git-proxy.ts";
import { CLAUDE_DOCS, fakeHarness, git } from "../../agent-stage/test/support.ts";
import { sqliteOpen } from "../../sync/test/support.ts";
import { startUp, type UpStarted } from "../src/up.ts";
import { memorySecretStore } from "../src/up-secrets.ts";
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
        workflow: acme.fanout
  pools:
    dev: { providers: [{ type: local, isolation: direct }] }
  routing: [{ default: dev }]
  defaults: { runner: default, harness: claude-code }
`;

const RUNNER = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  # Fails only on a tree whose settings.txt says "broken" (P2-R2 M4: a branch that must lose).
  verify_commands: { test: "test -s README.md && ! grep -qsx broken settings.txt" }
`;

const BEST_BY = `      width: 3
      select: { strategy: best_by, by: "-diff.lines" }
`;
// Only the merged tree has both partitions' files (P2-R2 M4): neither branch nor the base passes.
const PARTITIONED = `      partitions:
        - { id: frontend, paths: ["web/**"] }
        - { id: backend, paths: ["api/**"] }
      integrate: { gates: [merged] }
`;
// Git detects the rename of legacy/ and conflicts on the second partition's new file there.
const CONFLICTING = `      partitions:
        - { id: move, paths: ["legacy/seed.txt", "current/seed.txt"] }
        - { id: add, paths: ["legacy/theme.txt"] }
      integrate: { gates: [tests] }
`;

function workflow(fanout: string, guard?: string) {
  return `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.fanout, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  gates:
    tests: { kind: command, run: "{{ runner.verify_commands.test }}", enforcement: hard_mandatory }
    merged: { kind: command, run: "test -f web/theme.txt && test -f api/settings.txt", enforcement: hard_mandatory }
  stages:
    - id: generate
      kind: fanout
${fanout}      stage: { kind: agent, agent: implement, permissions: workspace_write, outputs: [change] }
      gates: [tests]
    - id: open_pr
      kind: effect
      effector: github.open_pull_request
      input: change
      with: { draft: true }
${guard ? `      when: ${guard}\n` : ""}`;
}

const PARTITION_EDITS = {
  b1: "mkdir -p web && printf 'dark\\n' > web/theme.txt",
  b2: "mkdir -p api && printf 'enabled\\nstrict\\n' > api/settings.txt",
};

async function fixture(dir: string, fanout: string, edits: Record<string, string>, guard?: string) {
  const forge = await agentForge({
    dir,
    slug: SLUG,
    bot: BOT,
    files: { "README.md": "widget\n", "legacy/seed.txt": "seed\n" },
  });
  forge.grant(OWNER, "write");
  const harnesses = new Map<string, HarnessFactory>();
  for (const [branch, run] of Object.entries(edits)) {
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
    "workflows/fanout.yaml": workflow(fanout, guard),
  })) {
    const file = join(dir, ".factory", path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, yaml);
  }

  const proxy = await startFakeGitProxy(forge.bare);
  const publications: string[] = [];
  const warnings: string[] = [];
  const stateDir = join(dir, ".factory-local");
  let started: UpStarted | undefined;

  async function start(beforeHarness?: (branch: string, signal: AbortSignal) => Promise<void>) {
    const result = await startUp(
      {
        port: 0,
        agents: true,
        owner: OWNER,
        webDir: undefined,
        demo: false,
        stateDir,
        devUnsafeLocalSandbox: true,
        maxAgents: 3,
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
          gitProxy: {
            ...proxy,
            async open(request) {
              const session = await proxy.open(request);
              const target = `refs/heads/factory/${request.runId}/generate`;
              if (request.pushRefs.includes(target) && session.ok)
                publications.push(session.value.id);
              return session;
            },
          },
          cloneUrl: () => forge.bare,
          harnesses: (request): Record<string, HarnessFactory> => ({
            "claude-code": async (context) => {
              const branch = request.stage.branch ?? "";
              const harness = harnesses.get(branch);
              if (!harness)
                throw new Error(`Unexpected harness request for ${request.stage.id}/${branch}`);
              await beforeHarness?.(branch, context.signal);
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
        },
      },
    );
    if (!result.ok) throw new Error(result.message);
    started = result.started;
    if (!started.agents) throw new Error(`Agents did not start: ${warnings.join("\n")}`);
  }

  async function close() {
    const up = started;
    started = undefined;
    await up?.close();
  }

  async function read<T>(path: string): Promise<T> {
    if (!started) throw new Error("Factory is stopped");
    await started.source.sync();
    const response = await fetch(started.url + path);
    if (!response.ok) throw new Error(`GET ${path} failed with ${response.status}`);
    return (await response.json()) as T;
  }

  return {
    forge,
    publications,
    proxy,
    start,
    close,
    async admit() {
      forge.issue({
        title: "Update settings",
        body: "Apply the fixture changes.",
        label: "factory",
        actor: OWNER,
      });
      await started?.agents?.pollOnce();
      const runs = await read<RunsResponse>(API_ROUTES.runs);
      if (runs.length !== 1 || !runs[0])
        throw new Error(`Expected one intake run, got ${runs.length}: ${warnings.join("\n")}`);
      return runs[0].id;
    },
    async wait(runId: string, wanted: (detail: RunDetailResponse) => boolean, description: string) {
      const path = API_ROUTES.run.replace(":id", runId);
      const deadline = Date.now() + 45_000;
      let detail: RunDetailResponse;
      do {
        detail = await read<RunDetailResponse>(path);
        if (wanted(detail)) return detail;
        if (["blocked", "failed", "succeeded", "canceled"].includes(detail.run.status)) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      throw new Error(
        `Expected ${description}, got ${detail.run.status}. Recent events: ${JSON.stringify(detail.events.slice(-6).map(({ type, payload }) => ({ type, payload })))}. Warnings: ${warnings.slice(-6).join("\n")}`,
      );
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function withFixture(
  fanout: string,
  edits: Record<string, string>,
  test: (setup: Fixture) => Promise<void>,
  guard?: string,
) {
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-45-fanout-"));
  let setup: Fixture | undefined;
  try {
    setup = await fixture(dir, fanout, edits, guard);
    await test(setup);
  } finally {
    try {
      await setup?.close();
    } finally {
      try {
        await setup?.proxy.stop();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }
}

function candidates(events: FactoryEvent[]) {
  return events
    .filter((event) => event.type === "fanout.branch_completed")
    .map((event) => event.payload);
}

async function succeeded(setup: Fixture, runId: string) {
  return setup.wait(runId, (d) => d.run.status === "succeeded", "a successful run");
}

function expectPullHead({ forge }: Fixture, branch: string, head: string | undefined) {
  expect(head).toMatch(/^[0-9a-f]{40}$/);
  expect(forge.pulls).toHaveLength(1);
  const pull = forge.pulls[0];
  if (!pull) throw new Error("Missing pull request");
  expect(pull.head).toBe(branch);
  expect(forge.headOf(pull)).toBe(head);
}

function artifactCommit(events: FactoryEvent[], hash: string | undefined) {
  return events
    .filter((event) => event.type === "artifact.recorded" && event.typeVersion === 1)
    .map((event) => event.payload.manifest)
    .find((manifest) => manifest.hash === hash)?.git?.commit;
}

it("selects the smallest passing change out of three and opens a PR from its branch", async () => {
  await withFixture(
    BEST_BY,
    {
      b1: "printf 'one\\ntwo\\nthree\\n' > settings.txt",
      // The smallest change fails its gate (P2-R2 M4): selection must skip it for b3.
      b2: "printf 'broken\\n' > settings.txt",
      b3: "printf 'one\\ntwo\\n' > settings.txt",
    },
    async (setup) => {
      await setup.start();
      const runId = await setup.admit();
      const { events } = await succeeded(setup, runId);
      expect(candidates(events).toSorted((a, b) => a.branch.localeCompare(b.branch))).toMatchObject(
        [
          { branch: "b1", outcome: "candidate", metrics: { "diff.lines": 3 } },
          { branch: "b2", outcome: "disqualified", disqualifiedBy: "tests" },
          { branch: "b3", outcome: "candidate", metrics: { "diff.lines": 2 } },
        ],
      );
      const b2 = candidates(events).find((c) => c.branch === "b2");
      expect(
        events
          .filter((e) => e.type === "gate.result_recorded")
          .map((e) => e.payload)
          .find((r) => r.stage.branch === "b2"),
      ).toMatchObject({ gate: "tests", result: "fail", artifactHash: b2?.artifactHash });
      const selected = events.filter((e) => e.type === "fanout.selected");
      expect(selected).toHaveLength(1);
      expect(selected[0]?.payload).toMatchObject({ strategy: "best_by", kept: [{ branch: "b3" }] });
      expect(selected[0]?.payload.dropped).toContainEqual({ branch: "b2", reason: "disqualified" });
      const branch = `factory/${runId}/b3`;
      expectPullHead(
        setup,
        branch,
        artifactCommit(events, selected[0]?.payload.kept[0]?.artifactHash),
      );
      expect(await git(setup.forge.bare, ["show", `${branch}:settings.txt`])).toBe("one\ntwo");
    },
  );
}, 120_000);

it("merges both partitions, reruns the gate on the merge and opens the PR under a change-statistics guard", async () => {
  await withFixture(
    PARTITIONED,
    PARTITION_EDITS,
    async (setup) => {
      await setup.start();
      const runId = await setup.admit();
      const { events } = await succeeded(setup, runId);
      const integration = events.find((e) => e.type === "fanout.integrated")?.payload;
      expect(integration).toMatchObject({
        outcome: "merged",
        branches: ["b1", "b2"],
        stats: { paths: ["api/settings.txt", "web/theme.txt"], filesChanged: 2, linesChanged: 3 },
      });
      const gateResults = events
        .filter((e) => e.type === "gate.result_recorded")
        .map((e) => e.payload);
      expect(gateResults).toHaveLength(3);
      const branches = candidates(events);
      expect(branches).toHaveLength(2);
      for (const candidate of branches) {
        expect(candidate.outcome).toBe("candidate");
        expect(gateResults).toContainEqual(
          expect.objectContaining({
            stage: { id: "generate", attempt: 1, branch: candidate.branch },
            artifactHash: candidate.artifactHash,
            gate: "tests",
            result: "pass",
            cached: false,
          }),
        );
      }
      // The integrate gate passes only on a tree with both partitions' files: the merge.
      expect(gateResults[2]).toMatchObject({
        stage: { id: "generate", attempt: 1 },
        artifactHash: integration?.artifactHash,
        gate: "merged",
        result: "pass",
        cached: false,
      });
      const branch = `factory/${runId}/generate`;
      expectPullHead(setup, branch, artifactCommit(events, integration?.artifactHash));
      for (const id of ["b1", "b2"]) {
        await git(setup.forge.bare, [
          "merge-base",
          "--is-ancestor",
          `factory/${runId}/${id}`,
          branch,
        ]);
      }
      expect(await git(setup.forge.bare, ["show", `${branch}:web/theme.txt`])).toBe("dark");
      expect(await git(setup.forge.bare, ["show", `${branch}:api/settings.txt`])).toBe(
        "enabled\nstrict",
      );
    },
    "change.files_changed == 2 && change.lines_changed == 3",
  );
}, 120_000);

it("blocks with Git's conflict paths when two valid partitions cannot be merged", async () => {
  await withFixture(
    CONFLICTING,
    {
      b1: "mv legacy current",
      b2: "printf 'new\\n' > legacy/theme.txt",
    },
    async (setup) => {
      await setup.start();
      const runId = await setup.admit();
      const { events, run } = await setup.wait(
        runId,
        (d) => d.run.status === "blocked",
        "a blocked run",
      );
      expect(candidates(events).map((p) => p.outcome)).toEqual(["candidate", "candidate"]);
      const integration = events.find((e) => e.type === "fanout.integrated")?.payload;
      expect(integration).toMatchObject({ outcome: "conflict", branches: ["b1", "b2"] });
      const paths = ["current/theme.txt", "legacy/theme.txt"];
      expect(integration?.conflictPaths).toEqual(paths);
      const blocked = events.find(
        (e) => e.type === "run.status_changed" && e.payload.to === "blocked",
      );
      expect(blocked?.payload).toMatchObject({ reason: "conflict", blocked: { paths } });
      expect(run.blocked?.reason).toBe("conflict");
      for (const path of paths) expect(run.detail).toContain(path);
      expect(setup.forge.refSha(`refs/heads/factory/${runId}/generate`)).toBeUndefined();
      expect(setup.forge.pulls).toHaveLength(0);
    },
  );
}, 120_000);

it("restarts after a partition finishes and publishes the integration exactly once", async () => {
  await withFixture(PARTITIONED, PARTITION_EDITS, async (setup) => {
    let paused = false;
    await setup.start(async (branch, signal) => {
      if (branch !== "b2") return;
      paused = true;
      // Hold b2 before its edit until shutdown cancels its attempt and hands back its lease.
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      signal.throwIfAborted();
    });
    const runId = await setup.admit();
    const before = await setup.wait(
      runId,
      (d) => paused && candidates(d.events).length > 0,
      "one completed partition and one paused harness",
    );
    expect(candidates(before.events)).toMatchObject([{ branch: "b1", outcome: "candidate" }]);
    const ref = `refs/heads/factory/${runId}/generate`;
    expect(setup.forge.refSha(ref)).toBeUndefined();
    expect(setup.publications).toHaveLength(0);
    await setup.close();

    await setup.start();
    const { events } = await succeeded(setup, runId);
    expect(candidates(events).map((p) => [p.branch, p.outcome])).toEqual([
      ["b1", "candidate"],
      ["b2", "candidate"],
    ]);
    expect(events.filter((e) => e.type === "fanout.integrated")).toHaveLength(1);
    expect(setup.publications).toHaveLength(1);
    const sessionId = setup.publications[0];
    if (!sessionId) throw new Error("Missing integration session");
    const pushes = await setup.proxy.pushes(sessionId);
    const head = setup.forge.refSha(ref);
    expect(pushes).toMatchObject({ ok: true, value: [{ ref, newSha: head, accepted: true }] });
    expectPullHead(setup, `factory/${runId}/generate`, head);
  });
}, 120_000);

// Synthetic agent-stage attempts following ADR-0014 and ADR-0020; the harness replays JSONL.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { FIXTURES_DIR } from "@agentrail/harness/testkit/support";
import { createLocalProvider } from "@agentrail/sandbox/local";
import { createSessionEventRing, createWorkerSession } from "@agentrail/workflow";
import { afterEach, beforeEach, expect, it } from "vitest";
import { canary, matches, spellings } from "../../redteam/test/exit-credentials-canary.ts";
import { sessionFromRing } from "../../server/src/session-ring.ts";
import { teamApp } from "../../server/test/team-app.ts";
import {
  createAgentStageExecutor,
  defaultAgentsFactoryDir,
  HEADINGS,
  loadAgent,
} from "../src/index.ts";
import { startFakeGitProxy } from "./fake-git-proxy.ts";
import {
  baseRequest,
  CLAUDE_DOCS,
  FAKE_TOKEN,
  fakeHarness,
  forgeRepository,
  hooks,
  memoryBlobs,
  text,
} from "./support.ts";

const credential = canary("upstream-git");
const secrets = new Map([["upstream git", credential]]);
const runId = "r_demo913";
let dir: string;
let forge: Awaited<ReturnType<typeof forgeRepository>>;
let proxy: Awaited<ReturnType<typeof startFakeGitProxy>>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sf-p2-52-attempt-"));
  forge = await forgeRepository();
  proxy = await startFakeGitProxy(forge.bare);
});
afterEach(async () => {
  await proxy?.stop();
  await forge?.dispose();
  await rm(dir, { recursive: true, force: true });
});

async function attempt() {
  const agent = await loadAgent(defaultAgentsFactoryDir(), "triage");
  if (!agent.ok) throw Error(agent.error.message);
  const blobs = memoryBlobs();
  const fixture = await readFile(
    new URL("../../redteam/fixtures/claude-secret-keys.jsonl", import.meta.url),
    "utf8",
  );
  const stdout = join(dir, "events.jsonl");
  await writeFile(stdout, fixture.replaceAll(FAKE_TOKEN, JSON.stringify(credential).slice(1, -1)));
  // Three serializers writing the same logical task body. Only the raw control character is
  // illegal inside a JSON string; the known credential has four spellings outside JSON.
  const forms = spellings(credential);
  const tasks =
    '{"tasks":[' +
    forms
      .slice(1)
      .map((form, i) => `{"id":"task${i}","title":"Document output","body":"${form}"}`)
      .join(",") +
    "]}";
  const taskFile = join(dir, "tasks.json");
  await writeFile(taskFile, tasks);
  const fake = await fakeHarness({
    dir,
    sessionId: CLAUDE_DOCS,
    turns: [
      {
        prompt: HEADINGS.workItem,
        stdout: relative(FIXTURES_DIR, stdout),
        run: `mkdir -p .factory-out && cp '${taskFile.replaceAll("'", "'\\''")}' .factory-out/tasks.json`,
      },
    ],
  });
  const executor = createAgentStageExecutor({
    sandboxes: {
      local: {
        provider: createLocalProvider(),
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" },
      },
    },
    gitProxy: proxy,
    gitCredential: async () => ({
      ok: true,
      value: { token: credential, expiresAt: Date.now() + 600_000 },
    }),
    blobs,
    modelProxyUrl: "http://127.0.0.1:9",
    harnesses: { "claude-code": fake.factory },
    skills: {
      async fetch() {
        throw Error("unexpected skill");
      },
    },
  });
  const request = baseRequest({
    runId,
    agent: agent.value,
    baseSha: forge.baseSha,
    outputs: [{ name: "tasks", type: "factory/tasks" }],
  });
  return { blobs, fake, executor, request, tasks };
}

it("refuses a known forge credential in context pack text and briefing text before sending a turn", async () => {
  const { executor, request, fake } = await attempt();
  const forms = spellings(credential);
  expect(forms).toHaveLength(4);
  for (const value of forms) {
    for (const context of [
      { pack: { items: [{ id: "note", title: "Note", source: "record" as const, text: value }] } },
      { briefing: { repository: request.repo.slug, entries: [], text: value } },
    ]) {
      const result = await executor.run({ ...request, context }, hooks());
      expect(result.kind === "failed" && result.error.code).toBe("secret_in_prompt");
    }
  }
  expect(await fake.recorded()).toHaveLength(0);
  expect(proxy.tokens.length).toBe(forms.length * 2);
}, 90_000);

it("redacts the stored task list, transcript, retained session and viewer SSE after a recorded turn", async () => {
  const { executor, request, blobs, tasks } = await attempt();
  expect(JSON.parse(tasks).tasks.every((task: { body: string }) => task.body === credential)).toBe(
    true,
  );
  const lease = { leaseId: "exit52", runId, stage: request.stage };
  const ring = createSessionEventRing();
  const worker = createWorkerSession({
    sendEvents: async (events) => {
      ring.append(lease, events);
    },
  });
  const app = await teamApp({
    wave4: { session: sessionFromRing(ring, { leases: () => [lease.leaseId] }) },
  });
  try {
    const result = await executor.run(request, hooks({ onEvent: worker.onEvent }));
    expect(result.kind).toBe("submitted");
    if (result.kind !== "submitted") throw Error("no submitted task list");
    expect(proxy.tokens.includes(credential)).toBe(true);
    const stored = text(blobs, result.artifacts[0]?.hash ?? "");
    expect(JSON.parse(stored).tasks.map((t: { body: string }) => t.body)).toEqual(
      Array(3).fill("[redacted]"),
    );
    await worker.finish();
    const held = ring.subscribe(
      lease.leaseId,
      () => {},
      () => {},
    );
    held.close();
    const response = await app.peer(TEAM_API_ROUTES.runSession.replace(":id", runId));
    expect(response.status).toBe(200);
    const wire = response.text();
    ring.end(lease.leaseId);
    for (const output of [
      text(blobs, result.transcript?.hash ?? ""),
      JSON.stringify(held.tail),
      await wire,
    ]) {
      expect(output).toContain("toolu_01RtKey");
      expect(output).toContain("toolu_01RtValue");
      expect(output).toContain("[redacted]");
      expect(matches(output, secrets)).toEqual([]);
    }
  } finally {
    ring.end(lease.leaseId);
    app.close();
  }
}, 60_000);

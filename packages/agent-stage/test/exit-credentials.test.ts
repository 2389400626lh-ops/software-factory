// Synthetic agent-stage attempts following ADR-0014 and ADR-0020; the harness replays JSONL.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { FIXTURES_DIR } from "@agentrail/harness/testkit/support";
import { createLocalProvider } from "@agentrail/sandbox/local";
import {
  type AgentStageOutcome,
  createSessionEventRing,
  createWorkerSession,
} from "@agentrail/workflow";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  canary,
  guardSpellings,
  matches,
  spellings,
} from "../../redteam/test/exit-credentials-canary.ts";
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
const forms = spellings(credential);
// Each legal JSON spelling decodes to the same synthetic credential.
const tasks = `{"tasks":[${forms
  .slice(1)
  .map((form, i) => `{"id":"task${i}","title":"Document output","params":{"ref":"${form}"}}`)
  .join(",")}]}`;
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

async function attempt(format: "tasks" | "triage" = "tasks", content = tasks) {
  const agent = await loadAgent(defaultAgentsFactoryDir(), "triage");
  if (!agent.ok) throw Error(agent.error.message);
  const blobs = memoryBlobs();
  const fixture = await readFile(
    new URL("../../redteam/fixtures/claude-secret-keys.jsonl", import.meta.url),
    "utf8",
  );
  const stdout = join(dir, "events.jsonl");
  await writeFile(stdout, fixture.replaceAll(FAKE_TOKEN, JSON.stringify(credential).slice(1, -1)));
  const file = `${format}.json`;
  const source = join(dir, file);
  await writeFile(source, content);
  const fake = await fakeHarness({
    dir,
    sessionId: CLAUDE_DOCS,
    turns: [HEADINGS.workItem, HEADINGS.followUp].map((prompt) => ({
      prompt,
      stdout: relative(FIXTURES_DIR, stdout),
      run: `mkdir -p .factory-out && cp '${source.replaceAll("'", "'\\''")}' .factory-out/${file}`,
    })),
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
    maxFollowUps: 1,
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
    outputs: [{ name: format, type: `factory/${format}` }],
  });
  return { blobs, fake, executor, request };
}

async function expectRejected(
  result: AgentStageOutcome,
  { blobs, fake }: Awaited<ReturnType<typeof attempt>>,
) {
  if (result.kind !== "failed") throw Error("expected the credential-bearing output to fail");
  expect(result.error.code).toBe("output_invalid");
  expect(result.error.message).toContain("Remove the credential");
  expect(matches(result.error.message, secrets)).toEqual([]);
  const turns = await fake.recorded();
  expect(turns).toHaveLength(2);
  expect(turns[1]?.prompt).toContain("Remove the credential");
  expect(matches(turns[1]?.prompt ?? "", secrets)).toEqual([]);
  expect([...blobs.stored.values()].some((blob) => blob.mediaType === "application/json")).toBe(
    false,
  );
  return result;
}

it("refuses a known forge credential in context pack text and briefing text before sending a turn", async () => {
  const { executor, request, fake } = await attempt();
  const forms = guardSpellings(credential);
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

for (const format of ["tasks", "triage"] as const) {
  it(`asks for correction for each credential spelling in ${format}`, async () => {
    // Write one spelling per attempt so the raw scan cannot mask a decoded-only case.
    // The raw canary contains a literal control character and is rejected before JSON parsing.
    for (const form of forms) {
      const content =
        format === "triage"
          ? `{"class":"bugfix","risk":"low","summary":"Example","duplicateOf":"${form}"}`
          : `{"tasks":[{"id":"task","title":"Document output","params":{"ref":"${form}"}}]}`;
      const prepared = await attempt(format, content);
      const result = await prepared.executor.run(prepared.request, hooks());
      await expectRejected(result, prepared);
    }
  }, 90_000);
}

it("rejects a credential-bearing task list and redacts the transcript, retained session and viewer SSE", async () => {
  const prepared = await attempt();
  const { executor, request, blobs } = prepared;
  expect(
    JSON.parse(tasks).tasks.every(
      (task: { params: { ref: string } }) => task.params.ref === credential,
    ),
  ).toBe(true);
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
    const result = await expectRejected(
      await executor.run(request, hooks({ onEvent: worker.onEvent })),
      prepared,
    );
    expect(proxy.tokens.includes(credential)).toBe(true);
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

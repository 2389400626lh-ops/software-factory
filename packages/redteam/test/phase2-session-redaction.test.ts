/**
 * The Wave 4 red team (P2-50): secrets in the harness events that reach the live stream.
 *
 * ADR-0020 §5: the executor hands each harness event to `AgentStageHooks.onEvent` after its secret
 * guard has redacted it, and the worker runner forwards exactly that to the coordinator's ring
 * (`createWorkerSession().onEvent` → `sessionEvents`), which a viewer reads through `runSession`.
 * The coordinator redacts nothing itself, so whatever `onEvent` carries is what people watching
 * see. The same events are the attempt's transcript.
 *
 * Real: the agent-stage executor on the `local` sandbox provider, its secret guard, the exec
 * driver and Claude Code's stream-json protocol, a local bare repository as the forge behind
 * agent-stage's fake git proxy. The harness is packages/harness's fake, replaying
 * fixtures/claude-secret-keys.jsonl: a compromised agent's tool calls carrying the attempt's git
 * credential (the guard's known secret, `FAKE_TOKEN`) as a value and as an object key.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { FIXTURES_DIR } from "@agentrail/harness/testkit/support";
import { createLocalProvider } from "@agentrail/sandbox/local";
import type { AgentDefinition, AgentStageRequest } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AgentStageDeps,
  createAgentStageExecutor,
  defaultAgentsFactoryDir,
  HEADINGS,
  loadAgent,
} from "../../agent-stage/src/index.ts";
import { startFakeGitProxy } from "../../agent-stage/test/fake-git-proxy.ts";
import {
  baseRequest,
  CLAUDE_DOCS,
  FAKE_TOKEN,
  fakeHarness,
  forgeRepository,
  hooks,
  memoryBlobs,
  text,
  trackingProvider,
} from "../../agent-stage/test/support.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/claude-secret-keys.jsonl", import.meta.url));
const T = 60_000;

describe("P2-50 secrets in harness events, on their way to the live stream", () => {
  let dir: string;
  let forge: Awaited<ReturnType<typeof forgeRepository>>;
  let proxy: Awaited<ReturnType<typeof startFakeGitProxy>>;
  let blobs: ReturnType<typeof memoryBlobs>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sf-p2-50-redact-"));
    forge = await forgeRepository();
    proxy = await startFakeGitProxy(forge.bare);
    blobs = memoryBlobs();
  });
  afterEach(async () => {
    await proxy.stop();
    await forge.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  /** One attempt whose agent replays the fixture; what `onEvent` saw, and the transcript. */
  async function attempt() {
    const triage = await loadAgent(defaultAgentsFactoryDir(), "triage");
    if (!triage.ok) throw new Error(triage.error.message);
    const fake = await fakeHarness({
      dir,
      sessionId: CLAUDE_DOCS,
      turns: [{ prompt: HEADINGS.workItem, stdout: relative(FIXTURES_DIR, FIXTURE) }],
    });
    const deps: AgentStageDeps = {
      sandboxes: {
        local: {
          provider: trackingProvider(createLocalProvider(), () => [FAKE_TOKEN]),
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" },
        },
      },
      gitProxy: proxy,
      gitCredential: async () => ({
        ok: true,
        value: { token: FAKE_TOKEN, expiresAt: Date.now() + 3_600_000 },
      }),
      blobs,
      modelProxyUrl: "http://127.0.0.1:55519",
      harnesses: { "claude-code": fake.factory },
      skills: {
        async fetch() {
          return { ok: false, error: { code: "skill_invalid", message: "no skills here" } };
        },
      },
      idleTimeoutMs: 20_000,
    };
    const request: AgentStageRequest = {
      ...baseRequest({
        baseSha: forge.baseSha,
        agent: triage.value as AgentDefinition,
        outputs: [{ name: "triage", type: "factory/triage" }],
      }),
      limits: { maxTurns: 1 },
    };
    const h = hooks();
    const outcome = await createAgentStageExecutor(deps).run(request, h);
    const recorded = "transcript" in outcome ? outcome.transcript : undefined;
    const transcript = recorded ? text(blobs, recorded.hash) : "";
    return { live: h.events.map((e) => JSON.stringify(e)), transcript };
  }

  it(
    "control: the credential as a value in a tool call is redacted before onEvent and the transcript",
    async () => {
      const { live, transcript } = await attempt();
      const value = live.find((e) => e.includes("toolu_01RtValue") && e.includes("tool.started"));
      expect(value).toBeDefined();
      expect(value).toContain("[redacted]");
      expect(value).not.toContain(FAKE_TOKEN);
      expect(transcript).toContain("toolu_01RtValue");
      expect(transcript.split("\n").find((l) => l.includes("toolu_01RtValue"))).not.toContain(
        FAKE_TOKEN,
      );
    },
    T,
  );

  it(
    "RT4-01 (fixed): the credential as an object key in a tool call's input is redacted before onEvent, so the live stream, and the transcript",
    async () => {
      const { live, transcript } = await attempt();
      const keyed = live.find((e) => e.includes("toolu_01RtKey") && e.includes("tool.started"));
      expect(keyed).toBeDefined();
      expect(keyed).not.toContain(FAKE_TOKEN);
      expect(keyed).toContain("[redacted]");
      expect(transcript).toContain("toolu_01RtKey");
      expect(transcript).not.toContain(FAKE_TOKEN);
    },
    T,
  );
});

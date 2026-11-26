// The triage fixture in a Docker sandbox, after one runner setup command. Skipped without Docker; required when CI=true, like the
// verifier's. Containers are named sf-p1-19-agent-*, run with no network, and are removed after.
import { execFile, spawn, spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { claudeCodeProtocol, createExecDriver, sandboxProcessRunner } from "@agentrail/harness";
import { FAKE_HARNESS_PATH, FIXTURES_DIR } from "@agentrail/harness/testkit/support";
import type { Sandbox, SandboxProvider } from "@agentrail/sandbox";
import { createDockerProvider } from "@agentrail/sandbox/docker";
import type { AgentDefinition, GitProxy, GitSessionRequest } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import {
  createAgentStageExecutor,
  defaultAgentsFactoryDir,
  type HarnessFactory,
  HEADINGS,
  loadAgent,
} from "../src/index.ts";
import {
  baseRequest,
  CLAUDE_SIMPLE,
  FAKE_TOKEN,
  forgeRepository,
  hooks,
  memoryBlobs,
  text,
} from "./support.ts";

const exec = promisify(execFile);
const docker =
  spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 15_000 }).status === 0;
const runSuite = docker || process.env.CI === "true" ? describe : describe.skip;
const IMAGE = "sf-p1-19-agent-stage:local";
const PREFIX = "sf-p1-19-agent";
/** Where the test puts the forge repository inside the container: the "proxy" serves it from there. */
const REMOTE = "/tmp/sf-p1-19-forge.git";

async function* tarOf(dir: string): AsyncIterable<Uint8Array> {
  const tar = spawn("tar", ["-c", "-C", dir, "."], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", COPYFILE_DISABLE: "1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  for await (const chunk of tar.stdout) yield chunk as Uint8Array;
}

/** Puts the forge repository into each new container, where the session URL points. */
function withForge(inner: SandboxProvider, bare: string, created: Sandbox[]): SandboxProvider {
  return {
    ...inner,
    capabilities: () => inner.capabilities(),
    list: (labels) => inner.list(labels),
    async create(spec) {
      const box = await inner.create(spec);
      created.push(box);
      await box.files.putTar("forge-upload", tarOf(bare));
      const move = await box.exec(["mv", "forge-upload", REMOTE], {
        env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
        envMode: "replace",
      });
      for await (const _ of move.stdout);
      for await (const _ of move.stderr);
      expect(await move.exit).toEqual({ reason: "exit", code: 0 });
      return box;
    },
  };
}

/** A read-only git "proxy" whose session URL is the repository inside the container. */
function containerProxy(): GitProxy & { opened: GitSessionRequest[]; closed: string[] } {
  const proxy = {
    opened: [] as GitSessionRequest[],
    closed: [] as string[],
    async open(request: GitSessionRequest) {
      proxy.opened.push(request);
      return {
        ok: true as const,
        value: { id: "gs_docker", remoteUrl: `file://${REMOTE}`, expiresAt: request.expiresAt },
      };
    },
    async pushes() {
      return { ok: true as const, value: [] };
    },
    async close(id: string) {
      proxy.closed.push(id);
    },
  };
  return proxy;
}

/** The fake harness, copied into the container and run with the image's node. */
function containerHarness(run: string): HarnessFactory {
  return async ({ sandbox, root }) => {
    const manifest = {
      version: 1,
      scenarios: [
        {
          name: "stage/docker",
          harness: "claude-code",
          sessionId: CLAUDE_SIMPLE,
          turns: [{ prompt: HEADINGS.workItem, stdout: "simple.jsonl", run }],
        },
      ],
    };
    await sandbox.files.write("fake/fake-harness.mts", await readFile(FAKE_HARNESS_PATH));
    await sandbox.files.write(
      "fake/manifest.json",
      new TextEncoder().encode(JSON.stringify(manifest)),
    );
    await sandbox.files.write(
      "fake/simple.jsonl",
      await readFile(join(FIXTURES_DIR, "claude/simple.jsonl")),
    );
    return {
      ok: true,
      value: createExecDriver({
        protocol: claudeCodeProtocol(),
        runner: sandboxProcessRunner(sandbox, { root }),
        command: { path: "node", prefixArgs: [`${root}/fake/fake-harness.mts`] },
        extraEnv: {
          FAKE_HARNESS_SCENARIO: "stage/docker",
          FAKE_HARNESS_MANIFEST: `${root}/fake/manifest.json`,
          FAKE_HARNESS_PROMPT_MATCH: "contains",
        },
        // A 2-CPU CI runner is slow to start node in a container.
        timing: { signalGraceMs: 1000, exitGraceMs: 5000 },
      }),
    };
  };
}

async function ourContainers(): Promise<string[]> {
  const { stdout } = await exec("docker", [
    "ps",
    "-a",
    "--filter",
    `name=^/${PREFIX}-`,
    "--format",
    "{{.Names}}",
  ]);
  return stdout.split("\n").filter(Boolean);
}

runSuite("agent stage in a Docker sandbox", () => {
  it("runs the triage fixture in a container with no network and removes it after", async () => {
    if (!docker)
      throw new Error("CI=true requires a working Docker daemon for the agent stage Docker test");
    const context = fileURLToPath(new URL(".", import.meta.url));
    await exec("docker", ["build", "-q", "-t", IMAGE, "-f", join(context, "Dockerfile"), context], {
      timeout: 240_000,
    });
    const forge = await forgeRepository();
    const created: Sandbox[] = [];
    const inspected: { name: string; network: string; running: boolean }[] = [];
    try {
      const loaded = await loadAgent(defaultAgentsFactoryDir(), "triage");
      if (!loaded.ok) throw new Error(loaded.error.message);
      const triage = JSON.stringify({
        class: "bugfix",
        risk: "low",
        summary: "add() subtracts; make it add.",
      });
      const blobs = memoryBlobs();
      const proxy = containerProxy();
      const provider = withForge(
        createDockerProvider({ image: IMAGE, containerNamePrefix: PREFIX }),
        forge.bare,
        created,
      );
      const executor = createAgentStageExecutor({
        sandboxes: {
          docker: { provider, env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" } },
        },
        gitProxy: proxy,
        gitCredential: async () => ({
          ok: true,
          value: { token: FAKE_TOKEN, expiresAt: Date.now() + 3_600_000 },
        }),
        blobs,
        modelProxyUrl: "http://host.docker.internal:55519",
        harnesses: {
          // The turn needs the file the runner's setup command left in the checkout.
          "claude-code": containerHarness(
            `test -s setup/node-version && mkdir -p .factory-out && printf '%s' '${triage}' > .factory-out/triage.json`,
          ),
        },
        skills: {
          fetch: async () => ({ ok: false, error: { code: "skill_invalid", message: "none" } }),
        },
        // This test needs no network at all (the allowlist path through the egress gateway is
        // tested in packages/sandbox, ADR-0011).
        egress: () => ({ ok: true, value: { mode: "deny-all" } }),
        idleTimeoutMs: 60_000,
      });
      const request = {
        ...baseRequest({
          baseSha: forge.baseSha,
          agent: loaded.value as AgentDefinition,
          outputs: [{ name: "triage", type: "factory/triage" }],
        }),
        // One real setup command, with the image's own tools and no network (P1-41).
        runner: {
          name: "node",
          spec: { setup: ["mkdir setup && node --version > setup/node-version"] },
        },
        pool: {
          name: "docker",
          spec: { providers: [{ type: "docker", isolation: "container" as const }] },
        },
      };
      const h = hooks({
        onEvent: (event) => {
          if (event.type !== "session.started" || inspected.length > 0) return;
          const id = created[0]?.id;
          const name = `${PREFIX}-${id}`;
          const result = spawnSync(
            "docker",
            ["inspect", "--format", "{{.HostConfig.NetworkMode}} {{.State.Running}}", name],
            {
              encoding: "utf8",
            },
          );
          const [network = "", running = ""] = result.stdout.trim().split(" ");
          inspected.push({ name, network, running: running === "true" });
        },
      });
      const outcome = await executor.run(request, h);
      if (outcome.kind !== "submitted") throw new Error(JSON.stringify(outcome, null, 2));
      expect(JSON.parse(text(blobs, outcome.artifacts[0]?.hash ?? ""))).toEqual(JSON.parse(triage));
      expect(outcome.summary).toBe("fixture simple ok");
      expect(outcome.notes).toEqual([
        expect.stringMatching(
          /^Runner setup ran 1 command in \d+(\.\d)? s\. It left 1 untracked path, excluded from the change\.$/,
        ),
      ]);
      expect(proxy.opened[0]).toMatchObject({ reach: "loopback", pushRefs: [] });
      expect(proxy.closed).toEqual(["gs_docker"]);
      expect(inspected).toEqual([
        { name: expect.stringMatching(/^sf-p1-19-agent-/), network: "none", running: true },
      ]);
      expect(await ourContainers()).not.toContain(inspected[0]?.name);
    } finally {
      await Promise.allSettled(created.map((box) => box.destroy()));
      for (const name of await ourContainers().catch(() => [])) {
        await exec("docker", ["rm", "--force", name]).catch(() => {});
      }
      await forge.dispose();
    }
  }, 300_000);
});

if (!docker && process.env.CI !== "true") {
  it.skip("agent stage Docker test (needs a Docker daemon)", () => {});
}

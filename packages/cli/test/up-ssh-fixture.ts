import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { HarnessFactory } from "@agentrail/agent-stage";
import {
  claudeCodeProtocol,
  createExecDriver,
  MODEL_PROXY_PLACEHOLDER_KEY,
  sandboxProcessRunner,
} from "@agentrail/harness";
import { FAKE_HARNESS_PATH } from "@agentrail/harness/testkit";
import type { FakeTurn } from "../../agent-stage/test/support.ts";

export const useSshFixture = process.env.SANDBOX_REFERENCE_TESTS === "1";

export function sshFixtureConfig() {
  const { SANDBOX_SSH_IDENTITY_FILE: identityFile, SANDBOX_SSH_KNOWN_HOSTS: knownHostsFile } =
    process.env;
  const port = Number(process.env.SANDBOX_SSH_PORT);
  if (!identityFile || !knownHostsFile || !port)
    throw new Error("The sandbox suite must provision sshd and pin its host key");
  return {
    host: "127.0.0.1",
    port,
    user: "sandbox",
    identityFile,
    knownHostsFile,
    egress: "tunnels-only",
  };
}

const modelProbe = `node -e '
  (async () => {
    const { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: base } = process.env;
    if (key !== ${JSON.stringify(MODEL_PROXY_PLACEHOLDER_KEY)} ||
        !/^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/anthropic$/.test(base) ||
        process.env.GITHUB_TOKEN || process.env.OPENAI_API_KEY) process.exit(1);
    const result = await fetch(base + "/v1/models", { headers: { "x-api-key": key } });
    if (!result.ok || (await result.json()).fixture !== "ssh-model") process.exit(1);
  })().catch(() => process.exit(1));
'`;

export function sshFakeHarness(plan: { turns: FakeTurn[]; sessionId: string }): HarnessFactory {
  return async ({ sandbox, root }) => {
    const fixture = await readFile(FAKE_HARNESS_PATH);
    await sandbox.files.write("fake-harness.ts", fixture);
    const turns = await Promise.all(
      plan.turns.map(async (turn, i) => {
        const name = `fixture-${i}.jsonl`;
        const stdout = await readFile(
          resolve(import.meta.dirname, "../../harness/fixtures", turn.stdout),
        );
        await sandbox.files.write(name, stdout);
        return {
          ...turn,
          stdout: `${root}/${name}`,
          run: `${modelProbe} && ${turn.run ?? "true"}`,
        };
      }),
    );
    const manifest = JSON.stringify({
      scenarios: [{ name: "ssh", harness: "claude-code", sessionId: plan.sessionId, turns }],
    });
    await sandbox.files.write("fixture.json", new TextEncoder().encode(manifest));
    return {
      ok: true,
      value: createExecDriver({
        protocol: claudeCodeProtocol(),
        runner: sandboxProcessRunner(sandbox, { root }),
        command: { path: "node", prefixArgs: [`${root}/fake-harness.ts`] },
        extraEnv: {
          FAKE_HARNESS_SCENARIO: "ssh",
          FAKE_HARNESS_MANIFEST: `${root}/fixture.json`,
          FAKE_HARNESS_PROMPT_MATCH: "contains",
        },
      }),
    };
  };
}

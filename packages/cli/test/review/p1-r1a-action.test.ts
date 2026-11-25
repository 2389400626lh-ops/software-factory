import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createVerifierProvider } from "@agentrail/verifier";
import { expect, it } from "vitest";

const exec = promisify(execFile);
// Builds the runner image and runs tests inside it: the sandbox-suite job's work
// (SANDBOX_REFERENCE_TESTS=1, like the other heavy Docker tests), not the unit-test jobs'.
const docker =
  process.env.SANDBOX_REFERENCE_TESTS === "1" &&
  spawnSync("docker", ["info"], { timeout: 15_000 }).status === 0;
const run = docker ? it : it.skip;
const image = "sf-p1-f2-runner:local";

run(
  "ACT-01: the dogfood runner can start Git for the repository test suite",
  async () => {
    const root = fileURLToPath(new URL("../../../../", import.meta.url));
    await exec("docker", ["build", "-f", "action/runner/Dockerfile", "-t", image, "."], {
      cwd: root,
    });
    const name = `sf-p1-f2-toolchain-${process.pid}`;
    try {
      const probe = spawnSync(
        "docker",
        [
          "run",
          "--pull=never",
          "--rm",
          "--network",
          "none",
          "--name",
          name,
          image,
          "sh",
          "-c",
          "bun --version && node --version && git --version",
        ],
        { encoding: "utf8" },
      );
      expect(probe.stdout).toContain("1.4.5");
      expect(probe.stdout).toContain("v24.");
      expect(probe.status, probe.stderr).toBe(0);
    } finally {
      spawnSync("docker", ["rm", "--force", name]);
    }
    const { stdout } = await exec("git", ["rev-parse", "HEAD"], { cwd: root });
    const sha = stdout.trim();
    const revision = { sha, ref: "HEAD" };
    const signal = AbortSignal.timeout(120_000);
    let outcome: { code: number | null; stdout: string; stderr: string } | undefined;
    let disposal: unknown;
    const pass = await createVerifierProvider({
      namePrefix: `sf-p1-f2-runner-${process.pid}`,
      evidence: {
        async put({ content, ...link }) {
          return { ...link, hash: createHash("sha256").update(content).digest("hex") };
        },
      },
      resolveRunner: () => ({
        environment: { image },
        resources: { cpu: 4, memory_gb: 8 },
        setup: [
          "(cd /opt/factory-ci && find . -name node_modules -prune -type d | tar -cf - -T -) | tar -xf -",
        ],
      }),
    })(
      {
        repo: { slug: "software-factory", url: root },
        base: revision,
        head: revision,
        artifactHash: `sha256:${createHash("sha256").update(sha).digest("hex")}`,
        files: [],
        author: { kind: "user", login: "fixture" },
        labels: [],
      },
      { signal },
    );
    try {
      // The repository's Git-using tests (they create repositories with git), offline, in the
      // runner image through the verifier. F2 ran the whole suite this way by hand; the whole
      // suite takes longer than a 2-CPU CI runner allows here.
      const result = await pass.exec("head", {
        argv: ["bun", "test", "packages/verify/test/git-tree.test.ts"],
        timeoutMs: 110_000,
      });
      // Settle the result before disposing, so a disposal error can't hide it.
      outcome = result;
    } finally {
      try {
        await pass.dispose();
      } catch (error) {
        disposal = error;
      }
    }
    expect(outcome?.code, `${outcome?.stdout}\n${outcome?.stderr}`).toBe(0);
    expect(disposal).toBeUndefined();
  },
  180_000,
);

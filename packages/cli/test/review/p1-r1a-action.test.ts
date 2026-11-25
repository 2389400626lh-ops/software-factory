import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createVerifierProvider } from "@agentrail/verifier";
import { expect, it } from "vitest";

const exec = promisify(execFile);
const docker = spawnSync("docker", ["info"], { timeout: 15_000 }).status === 0;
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
      const result = await pass.exec("head", { argv: ["bun", "run", "test"], timeoutMs: 110_000 });
      expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    } finally {
      await pass.dispose();
    }
  },
  180_000,
);

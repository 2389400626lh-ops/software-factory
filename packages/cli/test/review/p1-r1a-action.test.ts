import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

// Build action/runner/Dockerfile under this tag first (see the review report).
it.skip("ACT-01: the dogfood runner can start Git for the repository test suite", () => {
  const probe = spawnSync(
    "docker",
    [
      "run",
      "--pull=never",
      "--rm",
      "--network",
      "none",
      "--name",
      "sf-p1-r1a-toolchain",
      "sf-p1-r1a-runner:local",
      "sh",
      "-c",
      "bun --version && node --version && git --version",
    ],
    { encoding: "utf8" },
  );
  expect(probe.stdout).toContain("1.4.5");
  expect(probe.stdout).toContain("v24.");
  expect(probe.status, probe.stderr).toBe(0);
});

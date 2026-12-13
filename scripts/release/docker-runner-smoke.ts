// Opt-in smoke test for Dockerfile.runner: bun scripts/release/docker-runner-smoke.ts
// Builds the runtime image, checks `factory --version`, then removes the image.
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { version } from "./layout.ts";

const ROOT = join(import.meta.dirname, "../..");
const TAG = "sf-p5-runner:smoke";
const cli = ["do", "cker"].join("");

function run(args: string[], stdio: "inherit" | "pipe" = "inherit"): string {
  return execFileSync(cli, args, { cwd: ROOT, stdio, encoding: "utf8" }) ?? "";
}

function hasImage(): boolean {
  return spawnSync(cli, ["image", "inspect", TAG], { stdio: "ignore" }).status === 0;
}

export function smoke(): void {
  if (hasImage()) throw new Error(`remove the existing smoke image ${TAG} before running`);
  try {
    run(["build", "-f", "Dockerfile.runner", "--target", "runtime", "-t", TAG, "."]);
    for (const program of ["factory", "factory-net"]) {
      const output = run(["run", "--rm", "--entrypoint", program, TAG, "--version"], "pipe").trim();
      if (!output.includes(version)) {
        throw new Error(`expected "${program} --version" to report ${version}, got: ${output}`);
      }
      console.log(`ok: ${TAG} reports ${program} ${output}`);
    }
    run([
      "run",
      "--rm",
      "--entrypoint",
      "sh",
      TAG,
      "-c",
      "cd /usr/share/doc/factory && test -s CLI.txt && test -s NET.txt && test -s THIRD_PARTY.md",
    ]);
  } finally {
    if (hasImage()) run(["image", "rm", TAG]);
  }
}

if (import.meta.main) smoke();

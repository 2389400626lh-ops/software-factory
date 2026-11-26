import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { copyGateway } from "./build.ts";
import { archiveEntries, ROOT } from "./layout.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p1-f12-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("stages only the gateway build inputs even with extra local files", () => {
  const src = join(dir, "source");
  for (const path of ["go.mod", "Dockerfile.gateway", "internal/gateway", "cmd/egress-image"])
    cpSync(join(ROOT, "go/factory-net", path), join(src, path), { recursive: true });
  writeFileSync(join(src, "internal/gateway/local-only"), "");
  copyGateway(src, join(dir, "stage"));
  expect(archiveEntries(dir, "stage")).toEqual([
    "stage",
    "stage/Dockerfile",
    "stage/cmd",
    "stage/cmd/egress-image",
    "stage/cmd/egress-image/main.go",
    "stage/go.mod",
    "stage/internal",
    "stage/internal/gateway",
    "stage/internal/gateway/connect.go",
    "stage/internal/gateway/gateway.go",
  ]);
});

it("admits exactly the tracked workspace manifests and lockfile to the agent image context", () => {
  const { workspaces } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    workspaces: string[];
  };
  const manifests = execFileSync(
    "git",
    ["ls-files", ...workspaces.map((w) => `:(glob)${w}/package.json`)],
    { cwd: ROOT, encoding: "utf8" },
  )
    .trim()
    .split("\n");
  const patterns = readFileSync(join(ROOT, "action/runner/Dockerfile.agent.dockerignore"), "utf8")
    .trim()
    .split("\n")
    .filter((line) => !line.startsWith("#"));
  expect(patterns.shift()).toBe("**");
  expect(patterns.sort()).toEqual(
    ["bun.lock", "package.json", ...manifests].map((f) => `!${f}`).sort(),
  );
});

interface WorkflowJob {
  permissions?: Record<string, string>;
  steps: { id?: string; run?: string; uses?: string }[];
}
const template = join(ROOT, "scripts/release/github-release.yml");
const workflow = Bun.YAML.parse(
  readFileSync(
    existsSync(template) ? template : join(ROOT, ".github/workflows/github-release.yml"),
    "utf8",
  ),
) as {
  permissions: Record<string, string>;
  jobs: Record<"build" | "release" | "attest", WorkflowJob>;
};

it("confines attestation permissions to the artifact-only job", () => {
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.jobs.build.permissions ?? workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.jobs.release.permissions).toEqual({ contents: "write" });
  expect(workflow.jobs.attest.permissions?.["id-token"]).toBe("write");
  expect(workflow.jobs.attest.steps.map((s) => s.uses?.split("@")[0])).toEqual([
    "actions/download-artifact",
    "actions/attest-build-provenance",
  ]);
});

it("rejects off-main commits and moved tags before drafting", () => {
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "tag.gpgsign=false",
        ...args,
      ],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "packages/cli"), { recursive: true });
  writeFileSync(join(dir, "packages/cli/package.json"), '{"version":"1.0.0"}');
  git("add", "packages");
  git("commit", "-qm", "release");
  const built = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", built);
  git("tag", "-a", "v1.0.0", "-m", "release");
  mkdirSync(join(dir, "release"));
  // Replace the forge client entirely. Git fetches the tag from this local repository.
  const run = (job: WorkflowJob, id: string) => {
    const script = job.steps.find((s) => s.id === id)?.run;
    if (!script) throw new Error(`missing workflow step ${id}`);
    const runner = mkdtempSync(join(dir, "runner-"));
    return spawnSync("bash", ["-ec", `gh() { echo "$*"; };\n${script}`], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        GIT_CONFIG_NOSYSTEM: "1",
        GITHUB_REF_TYPE: "tag",
        GITHUB_REF_NAME: "v1.0.0",
        GITHUB_REF: "refs/tags/v1.0.0",
        GITHUB_OUTPUT: join(runner, "output"),
        RUNNER_TEMP: runner,
        BUILT_COMMIT: built,
        GITHUB_SERVER_URL: dir,
        GITHUB_REPOSITORY: "",
      },
    });
  };
  expect(run(workflow.jobs.build, "revision").status).toBe(0);
  const valid = run(workflow.jobs.release, "draft");
  expect(valid.status).toBe(0);
  expect(valid.stdout).toContain("release create");
  git("commit", "--allow-empty", "-qm", "off-main");
  expect(run(workflow.jobs.build, "revision").status).toBe(1);
  git("tag", "-f", "v1.0.0");
  const moved = run(workflow.jobs.release, "draft");
  expect(moved.status).toBe(1);
  expect(moved.stderr).toContain("Release tag moved");
  expect(moved.stdout).not.toContain("release create");
});

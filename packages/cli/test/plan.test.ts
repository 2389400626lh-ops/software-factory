import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { run } from "../src/main.ts";
import { type PlanRuntime, plan } from "../src/plan.ts";
import { parsePlanArgs } from "../src/plan-args.ts";
import { type TempRepo, tempRepo } from "./repos.ts";

let repo: TempRepo;
let base: string;
const workflow = ".factory/workflows/verify.pull-request.yaml";
const overlay = ".factory/workflows/review.yaml";

beforeEach(() => {
  repo = tempRepo();
  repo.init();
  expect(run(["init", "--verify-only", "--no-editor"], { cwd: repo.dir }).code).toBe(0);
  repo.write({
    [overlay]: `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: review, version: 1, domain: software }
extends: verify.pull-request@1
spec: {}
`,
  });
  base = repo.commit();
});
afterEach(() => repo.dispose());

async function review(flags: string[], rt: Partial<PlanRuntime> = {}) {
  const parsed = parsePlanArgs(flags);
  if (parsed === "help" || !parsed.ok) throw new Error("Invalid plan arguments");
  let stdout = "";
  let stderr = "";
  const code = await plan(parsed.args, {
    cwd: repo.dir,
    env: {},
    out: (s) => {
      stdout += s;
    },
    err: (s) => {
      stderr += s;
    },
    ...rt,
  });
  return { code, stdout, stderr };
}

it("attributes an effective change to the template in each workflow that inherits it", async () => {
  repo.write({
    [workflow]: readFileSync(join(repo.dir, workflow), "utf8").replace("id: verify", "id: inspect"),
  });
  const result = await review(["--base", base, "--json"]);
  expect(result.code).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.documents).toHaveLength(2);
  expect(report.documents[0]).toMatchObject({
    name: "review",
    layers: expect.arrayContaining([expect.objectContaining({ role: "base", file: workflow })]),
  });
  expect((await review([])).stdout).toContain("inherited from verify.pull-request@1");
  expect((await review(["--base", base, "--head", base])).stdout).toContain(
    "No change to the effective configuration.",
  );
});

it("attributes gate reordering and removal to an intermediate overlay", async () => {
  const leaf = ".factory/workflows/downstream.yaml";
  repo.write({
    [leaf]: readFileSync(join(repo.dir, overlay), "utf8")
      .replace("name: review", "name: downstream")
      .replace("extends: verify.pull-request@1", "extends: review@1"),
  });
  const baseline = repo.commit();
  const patch = readFileSync(join(repo.dir, overlay), "utf8").replace(
    "spec: {}",
    "spec:\n  stages: [{ id: verify, gates: [secret_scan, protected_paths] }]",
  );
  repo.write({ [overlay]: patch });
  const result = await review(["--base", baseline, "--json"]);
  expect(result.code).toBe(0);
  const downstream = JSON.parse(result.stdout).documents.find(
    (d: { name: string }) => d.name === "downstream",
  );
  expect(downstream.layers).toMatchObject([
    {
      role: "base",
      file: overlay,
      changes: expect.arrayContaining([
        expect.objectContaining({ op: "remove", before: "diff_limits" }),
        expect.objectContaining({ op: "reorder", path: "spec.stages[verify].gates" }),
      ]),
    },
  ]);
});

it("refuses to attach a plan to another commit", async () => {
  repo.write({ note: "next" });
  const other = repo.commit();
  const result = await review(["--base", base, "--head", base, "--sha", other, "--publish"]);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("--sha must match");
});

it("publishes diagnostics and diff for the specified head even with different files on disk", async () => {
  const gate = ".factory/gates/diff_limits.yaml";
  repo.write({
    [gate]: readFileSync(join(repo.dir, gate), "utf8").replace("max_files: 40", "max_files: many"),
  });
  const head = repo.commit();
  repo.git("checkout", "--detach", base);
  const summary = join(repo.dir, "summary.md");
  const result = await review(["--base", base, "--head", head, "--publish"], {
    env: {
      GITHUB_TOKEN: "test-token-config",
      GITHUB_API_URL: "https://forge.invalid",
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_REPOSITORY: "example/repo",
    },
    fetch: async (url, init) => {
      expect(url.pathname).toBe("/repos/example/repo/check-runs");
      expect(init.method).toBe("POST");
      const body = JSON.parse(String(init.body));
      expect(body).toMatchObject({
        name: "Factory config",
        head_sha: head,
        conclusion: "failure",
        output: {
          annotations: expect.arrayContaining([
            expect.objectContaining({ path: gate, annotation_level: "failure" }),
          ]),
        },
      });
      expect(body.output.summary).toContain('spec.max_files: 40 → "many"');
      return Response.json({ id: 1 }, { status: 201 });
    },
  });
  expect(result.stderr).toBe("");
  expect(result.code).toBe(1);
  expect(readFileSync(summary, "utf8")).toContain("Factory config: 1 error");
});

it("reports deletion of the entire config and fails validation", async () => {
  repo.remove(".factory");
  const result = await review(["--json"]);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    head: { exists: false },
    validation: { ok: false, problems: [{ code: "no-factory-dir" }] },
  });
});

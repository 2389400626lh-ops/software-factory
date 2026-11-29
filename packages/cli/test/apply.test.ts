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
import { runAsync } from "../src/main.ts";

let repo: string;
const run = (...args: string[]) => runAsync(["apply", ...args], { cwd: repo });
const gate = (name: string) => ({
  apiVersion: "factory/v1beta1",
  kind: "Gate",
  metadata: { name },
  spec: { kind: "command", run: "true", enforcement: "advisory" },
});
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "sf-p3-25-"));
  cpSync(join(import.meta.dirname, "fixtures/valid-minimal/.factory"), join(repo, ".factory"), {
    recursive: true,
  });
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));
it("plans and applies multi-document inputs in path order, then reports unchanged", async () => {
  writeFileSync(
    join(repo, "configs.yaml"),
    [gate("lint"), gate("build")].map((g) => JSON.stringify(g)).join("\n---\n"),
  );
  const plan = await run("configs.yaml", "--json", "--dry-run");
  expect(plan.code, plan.stdout).toBe(0);
  expect(JSON.parse(plan.stdout).changes).toEqual([
    { action: "create", path: "gates/build.yaml" },
    { action: "update", path: "gates/lint.yaml" },
  ]);
  expect(existsSync(join(repo, ".factory/gates/build.yaml"))).toBe(false);
  expect(await run("configs.yaml", "--json")).toEqual(plan);
  expect((await run("configs.yaml")).stdout).toBe(
    "unchanged gates/build.yaml\nunchanged gates/lint.yaml\n",
  );
});
it("rejects a batch with unresolved references before publishing any file", async () => {
  mkdirSync(join(repo, "inputs"));
  writeFileSync(join(repo, "inputs/a.json"), JSON.stringify(gate("new_gate")));
  const workflow = readFileSync(join(repo, ".factory/workflows/dev.issue-to-pr.yaml"), "utf8");
  writeFileSync(
    join(repo, "inputs/z.yaml"),
    workflow.replace("profile: triage", "profile: missing_profile"),
  );
  const result = await run("inputs", "--json");
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).error).toContain("missing_profile");
  expect(existsSync(join(repo, ".factory/gates/new_gate.yaml"))).toBe(false);
  expect(readFileSync(join(repo, ".factory/workflows/dev.issue-to-pr.yaml"), "utf8")).toBe(
    workflow,
  );
});
it("applies a JSON team policy and refuses an invalid replacement", async () => {
  const policy = { apiVersion: "factory/v1beta1", kind: "TeamPolicy", spec: {} };
  writeFileSync(join(repo, "input.json"), JSON.stringify(policy));
  const applied = await run("input.json");
  expect(applied.code, applied.stderr).toBe(0);
  const file = join(repo, ".factory/team-policy.json");
  const original = readFileSync(file, "utf8");
  writeFileSync(join(repo, "input.json"), JSON.stringify({ ...policy, spec: { unknown: true } }));
  expect((await run("input.json")).code).toBe(1);
  expect(readFileSync(file, "utf8")).toBe(original);
});

it("updates an existing document by identity and preserves versioned workflow bases", async () => {
  const dir = join(repo, ".factory/gates"),
    source = join(repo, "in.json");
  const old = readFileSync(join(dir, "lint.yaml"));
  rmSync(join(dir, "lint.yaml"));
  writeFileSync(join(dir, "first-lint.yml"), old);
  writeFileSync(source, JSON.stringify(gate("lint")));
  expect((await run("in.json")).stdout).toBe("update gates/first-lint.yml\n");
  const base = join(repo, ".factory/workflows/dev.issue-to-pr.yaml");
  const before = readFileSync(base, "utf8");
  writeFileSync(
    source,
    JSON.stringify({
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: "dev.issue-to-pr", version: 8 },
      extends: "dev.issue-to-pr@7",
      spec: {},
    }),
  );
  const applied = await run("in.json");
  expect(applied.code, applied.stderr).toBe(0);
  expect(applied.stdout).toBe("create workflows/dev.issue-to-pr.v8.yaml\n");
  expect(readFileSync(base, "utf8")).toBe(before);
});

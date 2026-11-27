import { join } from "node:path";
import type { WorkItem } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { loadProfiles, readProfileDirectory } from "../src/index.ts";

const EXAMPLES = join(import.meta.dirname, "..", "..", "..", "examples", "profiles");

const work = (fields: Partial<WorkItem> = {}): WorkItem => ({
  id: "wi_01JD5Q8Z2M3N4P5Q6R7S8T9V0W",
  title: "Fix the login redirect",
  source: { type: "github.issue_labeled" },
  requester: { kind: "user", id: "github:octocat" },
  domain: "software",
  createdAt: "2026-11-27T00:00:00Z",
  ...fields,
});

const doc = (name: string, match?: string) => ({
  file: `.factory/profiles/${name}.yaml`,
  data: {
    apiVersion: "factory/v1beta1",
    kind: "TaskProfile",
    metadata: { name },
    spec: { ...(match === undefined ? {} : { match }), context: { budget_tokens: 1000 } },
  },
});

describe("the profile catalog", () => {
  it("loads the example profiles and classifies work items with their CEL match", async () => {
    const loaded = await readProfileDirectory(EXAMPLES);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
    const catalog = loaded.value;
    expect(catalog.profiles.map((p) => p.name)).toEqual([
      "bugfix-small",
      "iac",
      "meta-propose",
      "perf-frame",
      "perf-optimize",
      "sre-readonly",
      "triage",
    ]);
    const bugfix = catalog.classify(work({ domain: "software", class: "bugfix" }));
    expect(bugfix.ok && bugfix.value).toMatchObject({ by: "match", matched: ["bugfix-small"] });
    expect(bugfix.ok ? bugfix.value.profile?.spec.resources?.arr?.agent : undefined).toBe(
      "acme/web-bugfix",
    );
    const sre = catalog.classify(work({ domain: "sre" }));
    expect(sre.ok ? sre.value.profile?.name : undefined).toBe("sre-readonly");
    // A feature isn't a small fix, and no other profile matches software.
    const feature = catalog.classify(work({ domain: "software", class: "feature" }));
    expect(feature.ok ? [feature.value.profile, feature.value.matched] : undefined).toEqual([
      undefined,
      [],
    ]);
  });

  it("uses a named profile, and refuses one that doesn't exist", () => {
    const loaded = loadProfiles([doc("triage"), doc("any", "true")]);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
    const named = loaded.value.classify(work(), "triage");
    expect(named.ok ? [named.value.profile?.name, named.value.by] : undefined).toEqual([
      "triage",
      "named",
    ]);
    const missing = loaded.value.classify(work(), "nope");
    expect(missing.ok ? undefined : missing.error.code).toBe("resource_not_found");
  });

  it("picks the first match in catalog order and reports every match", () => {
    const loaded = loadProfiles([doc("b-labels", "'urgent' in work.labels"), doc("a-all", "true")]);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
    const got = loaded.value.classify(work({ labels: ["urgent"] }));
    expect(got.ok ? [got.value.profile?.name, got.value.matched] : undefined).toEqual([
      "b-labels",
      ["b-labels", "a-all"],
    ]);
  });

  it("doesn't select a profile whose match fails on this work item, and says why", () => {
    const loaded = loadProfiles([doc("by-class", "work.class == 'docs'"), doc("fallback", "true")]);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
    // No `class`: the first match can't be evaluated, so it can't widen what the run gets.
    const got = loaded.value.classify(work());
    if (!got.ok) throw new Error(got.error.message);
    expect(got.value.profile?.name).toBe("fallback");
    expect(got.value.failed.map((f) => f.profile)).toEqual(["by-class"]);
  });

  it("refuses at load a match that doesn't type-check, an invalid profile and a duplicate name", () => {
    const typo = loadProfiles([doc("typo", "work.domian == 'software'")]);
    expect(typo.ok ? [] : typo.issues.map((i) => i.message)).toEqual([
      expect.stringContaining("profile typo: match:"),
    ]);
    const notBool = loadProfiles([doc("str", "work.title")]);
    expect(notBool.ok).toBe(false);
    const invalid = loadProfiles([
      { file: "x.yaml", data: { kind: "TaskProfile", metadata: { name: "x" } } },
    ]);
    expect(invalid.ok ? [] : invalid.issues[0]?.file).toBe("x.yaml");
    const twice = loadProfiles([doc("same"), doc("same")]);
    expect(twice.ok ? [] : twice.issues.map((i) => i.message)).toEqual([
      "two task profiles are named same",
    ]);
  });

  it("treats a missing profiles directory as an empty catalog", async () => {
    const got = await readProfileDirectory(join(EXAMPLES, "does-not-exist"));
    expect(got.ok ? got.value.profiles : undefined).toEqual([]);
  });
});

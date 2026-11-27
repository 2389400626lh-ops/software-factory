import { join } from "node:path";
import type { WorkItem } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { loadProfiles, type ProfileCatalog, readProfileDirectory } from "../src/index.ts";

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

/** Every profile in the catalog, as the eligible set: the caller's policy allows them all. */
const all = (catalog: ProfileCatalog) => ({ eligible: catalog.profiles.map((p) => p.name) });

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
    const bugfix = catalog.classify(work({ domain: "software", class: "bugfix" }), all(catalog));
    expect(bugfix.ok && bugfix.value).toMatchObject({ by: "match", matched: ["bugfix-small"] });
    expect(bugfix.ok ? bugfix.value.profile?.spec.resources?.arr?.agent : undefined).toBe(
      "acme/web-bugfix",
    );
    const sre = catalog.classify(work({ domain: "sre" }), all(catalog));
    expect(sre.ok ? sre.value.profile?.name : undefined).toBe("sre-readonly");
    // A feature isn't a small fix, and no other profile matches software.
    const feature = catalog.classify(work({ domain: "software", class: "feature" }), all(catalog));
    expect(feature.ok ? [feature.value.profile, feature.value.matched] : undefined).toEqual([
      undefined,
      [],
    ]);
  });

  it("uses a named profile, and refuses one that doesn't exist", () => {
    const loaded = loadProfiles([doc("triage"), doc("any", "true")]);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
    const named = loaded.value.classify(work(), { named: "triage", ...all(loaded.value) });
    expect(named.ok ? [named.value.profile?.name, named.value.by] : undefined).toEqual([
      "triage",
      "named",
    ]);
    const missing = loaded.value.classify(work(), { named: "nope", ...all(loaded.value) });
    expect(missing.ok ? undefined : missing.error.code).toBe("resource_not_found");
  });

  it("picks the first match in catalog order and reports every match", () => {
    const loaded = loadProfiles([doc("b-labels", "'urgent' in work.labels"), doc("a-all", "true")]);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
    const got = loaded.value.classify(work({ labels: ["urgent"] }), all(loaded.value));
    expect(got.ok ? [got.value.profile?.name, got.value.matched] : undefined).toEqual([
      "b-labels",
      ["b-labels", "a-all"],
    ]);
  });

  it("fails classification when a match that might have won can't be evaluated", () => {
    // A narrower rule ahead of a wider one: `class` is absent, so the first can't be evaluated.
    const loaded = loadProfiles([doc("by-class", "work.class == 'docs'"), doc("fallback", "true")]);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
    const got = loaded.value.classify(work(), all(loaded.value));
    expect(got.ok ? got.value.profile?.name : got.error).toMatchObject({
      code: "resource_invalid",
      retryable: false,
      message: expect.stringContaining("by-class"),
    });
  });

  it("fails classification on the cost limit too, with the work item as data only", () => {
    const heavy = "work.labels.all(x, work.labels.all(y, x == x && y == y))";
    const loaded = loadProfiles([doc("heavy", heavy), doc("fallback", "true")]);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
    const many = work({ labels: Array.from({ length: 300 }, (_, i) => `l${i}`) });
    const got = loaded.value.classify(many, all(loaded.value));
    expect(got.ok ? got.value.profile?.name : got.error.message).toContain("cost_limit");
    // A work item whose text looks like CEL is still only data.
    const sneaky = work({ title: "true || work.domain == 'x'", labels: ["a"] });
    const fine = loaded.value.classify(sneaky, all(loaded.value));
    expect(fine.ok ? fine.value.profile?.name : fine.error.message).toBe("heavy");
  });

  it("reports a failed match after the winner, which can't change the result", () => {
    const loaded = loadProfiles([doc("all", "true"), doc("by-class", "work.class == 'docs'")]);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
    const got = loaded.value.classify(work(), all(loaded.value));
    if (!got.ok) throw new Error(got.error.message);
    expect(got.value.profile?.name).toBe("all");
    expect(got.value.failed.map((f) => f.profile)).toEqual(["by-class"]);
  });

  it("selects only from the caller's eligible profiles, by name and by match", () => {
    const loaded = loadProfiles([
      doc("wide", "true"),
      doc("narrow", "work.domain == 'software'"),
      // Outside the policy, so never evaluated: its failure can't block classification.
      doc("broken", "work.class == 'docs'"),
    ]);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.issues));
    const catalog = loaded.value;
    const named = catalog.classify(work(), { named: "wide", eligible: ["narrow"] });
    expect(named.ok ? named.value : named.error).toMatchObject({ code: "policy_denied" });
    const matched = catalog.classify(work(), { eligible: ["narrow"] });
    expect(matched.ok ? [matched.value.profile?.name, matched.value.matched] : undefined).toEqual([
      "narrow",
      ["narrow"],
    ]);
    const none = catalog.classify(work(), { eligible: [] });
    expect(none.ok ? none.value.profile : "error").toBeUndefined();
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

import type { ResolvedSkill } from "@agentrail/resources";
import { describe, expect, it } from "vitest";
import { combineSkills, type FetchedSkill, fromResolved } from "../src/skills.ts";

const enc = (s: string) => new TextEncoder().encode(s);

const resolved = (id: string, executable = false): ResolvedSkill => ({
  id,
  name: id.slice(id.indexOf("/") + 1),
  version: "1.0.0",
  digest: `sha256:${"a".repeat(64)}`,
  files: [
    { path: "SKILL.md", content: enc(`---\nname: ${id}\n---\n`) },
    { path: "run.sh", content: enc("#!/bin/sh\n"), ...(executable ? { executable: true } : {}) },
  ],
  provenance: { served: "git", origin: "git" },
});

const agentSkill = (name: string): FetchedSkill => ({
  skill: {
    ref: `https://example.test/c.git#skills/${name}@${"b".repeat(40)}`,
    url: "https://example.test/c.git",
    directory: `skills/${name}`,
    commit: "b".repeat(40),
    name,
  },
  files: [{ path: "SKILL.md", content: enc("x\n") }],
});

describe("skills from a profile's resources", () => {
  it("renders resolved skills by name, pinned by digest, with no file modes", () => {
    const [one] = fromResolved([resolved("acme/tdd", true)]);
    expect(one?.skill).toEqual({
      ref: "acme/tdd@1.0.0",
      id: "acme/tdd",
      version: "1.0.0",
      digest: `sha256:${"a".repeat(64)}`,
      name: "tdd",
    });
    expect(one?.files.map((f) => Object.keys(f).sort())).toEqual([
      ["content", "path"],
      ["content", "path"],
    ]);
  });

  it("combines the agent's skills, the bundle's and extras in order, refusing a name twice", () => {
    const bundle = fromResolved([resolved("acme/tdd"), resolved("acme/changelog")]);
    const extras = fromResolved([resolved("vetted/flaky-tests")]);
    const all = combineSkills([agentSkill("review")], bundle, extras);
    expect(all.ok ? all.value.map((s) => s.skill.name) : all.error).toEqual([
      "review",
      "tdd",
      "changelog",
      "flaky-tests",
    ]);
    const clash = combineSkills([agentSkill("tdd")], bundle);
    expect(clash.ok ? undefined : clash.error).toEqual({
      code: "skill_invalid",
      message: `two skills are named tdd (https://example.test/c.git#skills/tdd@${"b".repeat(40)} and acme/tdd@1.0.0); rename one`,
      retryable: false,
    });
  });
});

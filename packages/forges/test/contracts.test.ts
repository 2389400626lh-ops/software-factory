import { expect, it } from "vitest";
import { effectMarker, statusKey, unresolvedCommitters } from "../src/index.ts";

it("makes stable markers and bounded run/stage keys without tuple collisions", () => {
  expect(effectMarker("run", "effect")).toMatch(/^<!-- factory:effect [a-f0-9]{64} -->$/);
  expect(statusKey("a/b", "c")).not.toBe(statusKey("a", "b/c"));
  expect(statusKey("a", "b")).toHaveLength(40);
});

it("excludes every unproven committer, including an email mapped elsewhere", () => {
  expect(unresolvedCommitters([{ sha: "a", committerEmail: "user@example.invalid" }])).toEqual([
    { commit: "a", kind: "unresolved", excluding: true },
  ]);
});

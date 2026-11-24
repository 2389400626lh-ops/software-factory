import type { Result } from "../src/index.ts";
import type { FakePR, FakeRepo } from "../src/testing/index.ts";
export const base = "a".repeat(40),
  head = "b".repeat(40),
  slug = "factory/demo";
export function fixture() {
  const pr: FakePR = {
    number: 7,
    title: "A change",
    base: { ref: "main", sha: base },
    head: { ref: "topic", sha: head },
    user: { login: "worker[bot]", type: "User" },
    labels: ["verify"],
    diff: "diff --git a/old b/new\n",
    files: [
      {
        filename: "new",
        previous_filename: "old",
        status: "renamed",
        additions: 2,
        deletions: 1,
        patch: "@@ -1 +2 @@",
      },
      { filename: "bin", status: "added", additions: 0, deletions: 0 },
    ],
  };
  const repo: FakeRepo = {
    slug,
    pulls: [pr],
    checks: [],
    contents: {
      [base]: { old: "before" },
      [head]: { new: "after", bin: Uint8Array.of(0, 200), large: new Uint8Array(1024 * 1024 + 1) },
    },
  };
  return { repo, pr };
}
export function unwrap<T>(result: Result<T>) {
  if (!result.ok) throw Error(result.error.message);
  return result.value;
}

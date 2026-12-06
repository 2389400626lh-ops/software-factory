import { canonicalJson, digestOfSync, type GateContext } from "@agentrail/gates";
import { expect, it } from "vitest";
import { createPmGateEvaluators, type PmIssueSet, type PmSpec } from "./index.ts";

const spec: PmSpec = {
  version: 1,
  title: "Checkout",
  requirements: [
    { id: "R1", text: "The checkout shall show the total." },
    {
      id: "R2",
      text: "When an item is added, changed, or removed, the checkout shall update the total.",
    },
    { id: "R3", text: "While payment is pending, the checkout shall disable submission." },
    { id: "R4", text: "If payment fails, then the checkout shall show the reason." },
    { id: "R5", text: "Where gift wrap is available, the checkout shall offer gift wrap." },
  ],
};
const issueSet: PmIssueSet = {
  version: 1,
  spec_hash: digestOfSync(spec),
  issues: [
    {
      key: "summary",
      title: "Update order summary",
      body: "Show and update the total. See https://tracker.example/guides?topic=checkout.",
      requirement_ids: ["R1", "R2"],
      depends_on: [],
    },
    {
      key: "payment",
      title: "Handle payment",
      body: "Implement distinct payment states and the gift wrap option.",
      requirement_ids: ["R3", "R4", "R5"],
      depends_on: ["summary"],
    },
  ],
};

async function evaluate(
  slot: "spec" | "issue_set",
  value: unknown,
  { currentSpec = spec, hash = digestOfSync(value) } = {},
) {
  const evaluator = createPmGateEvaluators(() => digestOfSync(currentSpec)).find((entry) =>
    entry.kinds.includes(slot === "spec" ? "builtin.pm_spec" : "builtin.pm_issue_set"),
  );
  if (!evaluator) throw new Error("Missing gate");
  // The evaluator only reads the scoped artifact reader, bound hash and cancellation signal.
  const kind = slot === "spec" ? "builtin.pm_spec" : "builtin.pm_issue_set";
  const ctx: GateContext = {
    gate: {
      name: slot,
      spec: { kind, enforcement: "hard_mandatory" },
      definitionDigest: digestOfSync(kind),
      timeoutMs: 1_000,
    },
    change: {
      artifactHash: hash,
      repo: { slug: "fixture/checkout", url: "https://forge.example/fixture/checkout" },
      base: { ref: "main", sha: "a".repeat(40) },
      head: { ref: "work", sha: "b".repeat(40) },
      files: [],
      author: { login: "fixture", kind: "bot" },
      labels: [],
    },
    reader: { patch: async () => "", readFile: async () => null },
    evidence: {
      put: async () => {
        throw new Error("Unexpected evidence write");
      },
    },
    signal: new AbortController().signal,
    artifacts: {
      async read(binding) {
        const artifact = binding.name === slot ? value : currentSpec;
        return new TextEncoder().encode(canonicalJson(artifact));
      },
    },
  };
  return evaluator.evaluate(ctx);
}

it("passes EARS requirements and an acyclic issue set with complete traceability", async () => {
  expect(await evaluate("spec", spec)).toMatchObject({ result: "pass" });
  expect(await evaluate("issue_set", issueSet)).toMatchObject({ result: "pass" });
  const reordered = { issues: issueSet.issues, version: 1, spec_hash: issueSet.spec_hash };
  expect(digestOfSync(reordered)).toBe(digestOfSync(issueSet));
  expect(await evaluate("issue_set", reordered)).toMatchObject({ result: "pass" });
});

it("rejects missing, malformed and unresolved requirements", async () => {
  for (const text of [
    "",
    "Show the total.",
    "The checkout shall.",
    "When , the checkout shall show the total.",
    "If payment fails the checkout shall show the reason.",
    "The checkout shall show TBD.",
    "The checkout shall show TODO.",
    "The checkout shall show ???.",
    "The checkout shall show [NEEDS CLARIFICATION].",
    "The checkout shall show the total.\nInclude taxes?",
  ]) {
    const invalid = { ...spec, requirements: [{ id: "R1", text }] };
    expect(await evaluate("spec", invalid), JSON.stringify(text)).toMatchObject({ result: "fail" });
  }
  expect(await evaluate("spec", { ...spec, requirements: [] })).toMatchObject({ result: "fail" });
  expect(await evaluate("spec", { ...spec, open_questions: ["Include taxes"] })).toMatchObject({
    result: "fail",
  });
});

it("rejects cycles, self-dependencies, and unknown or missing issue and requirement links", async () => {
  const [summary, payment] = issueSet.issues;
  if (!summary || !payment) throw new Error("Missing fixture");
  for (const issues of [
    [{ ...summary, depends_on: ["payment"] }, payment],
    [summary, { ...payment, depends_on: ["payment"] }],
    [summary, { ...payment, depends_on: ["unknown"] }],
    [summary],
    [summary, { ...payment, requirement_ids: ["R3", "R4", "R5", "R99"] }],
    [summary, payment, { ...payment, key: "orphan", requirement_ids: [] }],
    [summary, payment, { ...payment, depends_on: [] }],
  ]) {
    expect(await evaluate("issue_set", { ...issueSet, issues })).toMatchObject({ result: "fail" });
  }
});

it("rejects issue-set drift, a superseded spec and unresolved issue text", async () => {
  expect(await evaluate("issue_set", issueSet, { hash: digestOfSync(spec) })).toMatchObject({
    result: "fail",
  });
  expect(
    await evaluate("issue_set", issueSet, { currentSpec: { ...spec, title: "New checkout" } }),
  ).toMatchObject({ result: "fail" });
  const issues = issueSet.issues.map((issue) => ({ ...issue, body: "OPEN QUESTION: Payment?" }));
  expect(await evaluate("issue_set", { ...issueSet, issues })).toMatchObject({ result: "fail" });
});

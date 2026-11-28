import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type BudgetBlock,
  type FindingsReportInboxItem,
  type SpawnTaskList,
  type TeamPolicy,
  validate,
  validateRef,
} from "../src/index.ts";
import { examplesDir, readText } from "./support.ts";

/**
 * Team policy (team-policy.schema.json, ADR-0019) is kept on the coordinator as events, never in a
 * repository, so `factory validate` doesn't read it from `.factory/`. Its example is JSON, as the
 * directory's is, and this file checks it, with the other Wave 4-0 records nothing else validates.
 */
const example = JSON.parse(
  readText(join(examplesDir, "team-policy/team-policy.json")),
) as TeamPolicy;

const policy = (spec: Record<string, unknown>) => ({
  apiVersion: "factory/v1beta1",
  kind: "TeamPolicy",
  spec,
});

describe("the team policy example", () => {
  it("validates", () => {
    const result = validate("TeamPolicy", example);
    expect(result.ok ? [] : result.errors).toEqual([]);
  });

  it("sets every floor, allow list and budget once", () => {
    const { floors, allow, budgets } = example.spec;
    expect(Object.keys(floors ?? {}).sort()).toEqual(["approvals", "gates", "never_auto"]);
    expect(Object.keys(floors?.approvals ?? {}).sort()).toEqual([
      "before_effectors",
      "exclude",
      "min_count",
    ]);
    expect(Object.keys(floors?.never_auto ?? {}).sort()).toEqual(["classes", "paths", "tiers"]);
    expect(Object.keys(allow ?? {}).sort()).toEqual([
      "harnesses",
      "models",
      "profiles",
      "providers",
    ]);
    expect(Object.keys(budgets ?? {}).sort()).toEqual(["daily", "monthly"]);
    // One floor per gate kind: the policy domain refuses a kind listed twice.
    const kinds = (floors?.gates ?? []).map((g) => g.kind);
    expect(new Set(kinds).size).toBe(kinds.length);
    expect(floors?.gates?.some((g) => g.required === true)).toBe(true);
  });
});

describe("team policy rules", () => {
  it("accepts an empty spec: a policy that does nothing, which is how an admin clears one", () => {
    expect(validate("TeamPolicy", policy({})).ok).toBe(true);
  });

  it("refuses unknown keys, at the root and in the spec", () => {
    expect(validate("TeamPolicy", { ...policy({}), metadata: { name: "x" } }).ok).toBe(false);
    expect(validate("TeamPolicy", policy({ floor: {} })).ok).toBe(false);
  });

  it("lets a judge floor reach soft_mandatory, never hard_mandatory", () => {
    const judge = (enforcement: string) =>
      validate("TeamPolicy", policy({ floors: { gates: [{ kind: "llm_judge", enforcement }] } }));
    expect(judge("soft_mandatory").ok).toBe(true);
    expect(judge("hard_mandatory").ok).toBe(false);
    const command = validate(
      "TeamPolicy",
      policy({ floors: { gates: [{ kind: "command", enforcement: "hard_mandatory" }] } }),
    );
    expect(command.ok).toBe(true);
  });

  it("names a model provider as a selector's vendor", () => {
    expect(validate("TeamPolicy", policy({ allow: { providers: ["anthropic"] } })).ok).toBe(true);
    expect(validate("TeamPolicy", policy({ allow: { providers: ["anthropic/*"] } })).ok).toBe(
      false,
    );
  });
});

describe("the other Wave 4-0 records", () => {
  it("a budget block names its scope as a tagged union", () => {
    const block: BudgetBlock = {
      scope: { kind: "group", id: "platform" },
      window: "monthly",
      limitUsd: 500,
      spentUsd: 480.1,
      reservedUsd: 15,
      expectedUsd: 8.2,
    };
    expect(validateRef("user.schema.json#/$defs/BudgetBlock", block).ok).toBe(true);
    for (const scope of [
      { kind: "workflow", name: "dev.issue-to-pr" },
      { kind: "factory" },
      { kind: "team" },
    ]) {
      expect(validateRef("user.schema.json#/$defs/SpendScope", scope).ok, scope.kind).toBe(true);
    }
    expect(validateRef("user.schema.json#/$defs/SpendScope", { kind: "group" }).ok).toBe(false);
    expect(validateRef("user.schema.json#/$defs/SpendScope", { kind: "team", id: "x" }).ok).toBe(
      false,
    );
  });

  it("a spawn task list holds at most 50 tasks with ids and titles", () => {
    const list: SpawnTaskList = {
      tasks: [
        { id: "schema", title: "Add the invoice_status column" },
        { id: "api", title: "Expose invoice status", dependsOn: ["schema"] },
      ],
    };
    expect(validateRef("work-item.schema.json#/$defs/SpawnTaskList", list).ok).toBe(true);
    const many = { tasks: Array.from({ length: 51 }, (_, i) => ({ id: `t${i}`, title: "t" })) };
    expect(validateRef("work-item.schema.json#/$defs/SpawnTaskList", many).ok).toBe(false);
  });

  it("a findings report row stands apart from the run rows", () => {
    const row: FindingsReportInboxItem = {
      id: "findings_2026-11-20",
      kind: "findings_report",
      title: "Findings, week to 27 November",
      why: "7 findings in the week to 27 November",
      since: "2026-11-27T10:00:00.000Z",
      mine: true,
      audience: ["maintainer", "admin"],
      report: {
        reportId: "findings_2026-11-20",
        window: { from: "2026-11-20T00:00:00.000Z", to: "2026-11-27T00:00:00.000Z" },
        markdown: `sha256:${"7".repeat(64)}`,
        json: `sha256:${"8".repeat(64)}`,
        findings: 7,
      },
      actions: [{ id: "open", label: "Read the report" }],
    };
    expect(validateRef("inbox-item.schema.json#/$defs/FindingsReportInboxItem", row).ok).toBe(true);
    // It is no InboxItem: every one of those names a run.
    expect(validate("InboxItem", row).ok).toBe(false);
  });
});

import type { ValidationIssue } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { contractsSchemaValidator, toSchemaIssues } from "../src/real/schema-validator.ts";

const workflow = (stage: Record<string, unknown>, gates: Record<string, unknown> = {}) => ({
  apiVersion: "factory/v1beta1",
  kind: "WorkflowTemplate",
  metadata: { name: "demo", version: 1 },
  spec: {
    artifacts: { change: { type: "git/pull_request" } },
    stages: [stage],
    gates,
  },
});

const messages = (doc: unknown) =>
  contractsSchemaValidator
    .validate("WorkflowTemplate", doc)
    .map((i) => [i.path, i.keyword, i.message]);

describe("schema messages", () => {
  it("name the allowed values and the value given", () => {
    expect(messages(workflow({ id: "a", kind: "agnet", outputs: ["change"] }))).toContainEqual([
      "/spec/stages/0/kind",
      "enum",
      'must be one of "agent", "gate", "approval", "effect", "verify_live", "spawn", "wait", "fanout", "loop", not "agnet"',
    ]);
  });

  it("point an unknown property at its key and suggest the likely name", () => {
    const issues = contractsSchemaValidator.validate(
      "WorkflowTemplate",
      workflow({ id: "a", kind: "agent", output: ["change"] }),
    );
    const unknown = issues.find((i) => i.keyword === "unevaluatedProperties");
    expect(unknown).toMatchObject({
      path: "/spec/stages/0/output",
      at: "key",
      message: 'unknown property "output"; did you mean "outputs"?',
    });
  });

  it("say what a pattern means when the schema describes it", () => {
    expect(
      messages(workflow({ id: "open-pr", kind: "agent", outputs: ["change"] })),
    ).toContainEqual([
      "/spec/stages/0/id",
      "pattern",
      '"open-pr" doesn\'t match "^[a-z][a-z0-9_]{0,62}$" (A snake_case identifier that is also a valid CEL identifier)',
    ]);
  });

  it("name the expected type and the type given", () => {
    const doc = workflow({ id: "a", kind: "agent", outputs: "change" });
    expect(messages(doc)).toContainEqual([
      "/spec/stages/0/outputs",
      "type",
      "must be a list, not a string",
    ]);
  });

  it("name a missing property", () => {
    const doc = workflow({ id: "a", kind: "agent" });
    expect(messages(doc)).toContainEqual([
      "/spec/stages/0",
      "required",
      'missing required property "outputs"',
    ]);
  });

  it("explain a property-name pattern at the key", () => {
    const doc = workflow(
      { id: "a", kind: "agent", outputs: ["change"] },
      {
        "Bad-Name": { kind: "command", run: "true", enforcement: "advisory" },
      },
    );
    const issue = contractsSchemaValidator
      .validate("WorkflowTemplate", doc)
      .find((i) => i.keyword === "propertyNames");
    expect(issue).toMatchObject({ path: "/spec/gates/Bad-Name", at: "key" });
    expect(issue?.message).toContain('invalid name: "Bad-Name" doesn\'t match');
  });

  it("keep Ajv's message for a keyword it doesn't know", () => {
    const issue: ValidationIssue = {
      pointer: "/x",
      keyword: "multipleOf",
      message: "must be multiple of 2",
      schemaPath: "#/multipleOf",
      params: { multipleOf: 2 },
    };
    expect(toSchemaIssues([issue], { x: 3 })).toEqual([
      {
        path: "/x",
        keyword: "multipleOf",
        params: { multipleOf: 2 },
        message: "must be multiple of 2",
      },
    ]);
  });
});

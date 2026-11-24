import { describe, expect, it } from "vitest";
import { generateTypes } from "../scripts/generate-types.ts";
import type {
  FactoryEvent,
  GateSpec,
  InboxItem,
  RunStatusChangedEvent,
  Stage,
  WorkflowTemplate,
} from "../src/index.ts";
import { loadSchemas } from "../src/index.ts";
import { generatedDir, listFiles, readText } from "./support.ts";

describe("generated types", () => {
  it("match what the generator produces from the schemas (run `bun run gen` if this fails)", () => {
    const files = generateTypes(loadSchemas());
    expect(listFiles(generatedDir, ".ts")).toEqual(files.map((file) => file.name));
    for (const file of files) {
      expect(readText(`${generatedDir}/${file.name}`), file.name).toBe(file.content);
    }
  });

  it("are deterministic", () => {
    expect(generateTypes(loadSchemas())).toEqual(generateTypes(loadSchemas()));
  });

  it("rejects a schema it cannot name", () => {
    const [first] = loadSchemas();
    const untitled = { ...first, name: "x", id: "https://example.test/x.schema.json" } as const;
    expect(() => generateTypes([{ ...untitled, schema: { type: "object" } }])).toThrow(/title/);
    expect(() =>
      generateTypes([{ ...untitled, schema: { title: "X", $ref: "#/$defs/Missing" } }]),
    ).toThrow(/Missing/);
  });
});

// The checks below are for the type checker; `bun run typecheck` fails if a union stops
// narrowing. The functions also run, so the tests keep the code honest about its inputs.
describe("generated unions narrow on their tag", () => {
  const describeStage = (stage: Stage): string => {
    switch (stage.kind) {
      case "agent":
        return `${stage.id}: agent → ${stage.outputs.join(", ")}`;
      case "approval":
        return `${stage.id}: approval by ${stage.policy}`;
      case "effect":
        return `${stage.id}: ${stage.effector}`;
      case "loop":
        return `${stage.id}: loop of ${stage.body.length} until ${stage.until}`;
      case "fanout":
        return `${stage.id}: fanout of ${stage.width ?? stage.partitions?.length}`;
      case "gate":
      case "verify_live":
        return `${stage.id}: ${stage.gates.join(", ")}`;
      case "spawn":
        return `${stage.id}: spawn ${stage.template}`;
      case "wait":
        return `${stage.id}: wait`;
    }
  };

  it("for stages", () => {
    expect(
      describeStage({ id: "merge", kind: "effect", effector: "github.merge_pull_request" }),
    ).toBe("merge: github.merge_pull_request");
    expect(
      describeStage({
        id: "search",
        kind: "loop",
        until: "loop.generation >= 2",
        body: [{ id: "review", kind: "approval", policy: "one" }],
      }),
    ).toBe("search: loop of 1 until loop.generation >= 2");
  });

  it("for gates, including pack-contributed builtins", () => {
    const run = (gate: GateSpec): string | undefined =>
      gate.kind === "command" ? gate.run : undefined;
    const custom: GateSpec = {
      kind: "builtin.citations_resolve",
      enforcement: "hard_mandatory",
      with: { strict: true },
    };
    expect(run({ kind: "command", run: "make test", enforcement: "hard_mandatory" })).toBe(
      "make test",
    );
    expect(run(custom)).toBeUndefined();
  });

  it("for events, whose payload follows from the type", () => {
    const blockedReason = (event: FactoryEvent): string | undefined =>
      event.type === "run.status_changed" && event.payload.to === "blocked"
        ? event.payload.reason
        : undefined;
    const event: RunStatusChangedEvent = {
      id: "coord-a:1",
      node: "coord-a",
      seq: 1,
      hlc: "0001",
      type: "run.status_changed",
      typeVersion: 1,
      stream: "run:r_8f2c",
      actor: { kind: "system", component: "interpreter" },
      occurredAt: "2026-11-23T09:00:00Z",
      payload: {
        runId: "r_8f2c",
        from: "verifying",
        to: "blocked",
        reason: "budget_exceeded",
        waiting: { owner: { kind: "user", id: "erin" }, deadline: "2026-11-30T09:00:00Z" },
        blocked: {},
      },
    };
    expect(blockedReason(event)).toBe("budget_exceeded");
  });

  it("for Inbox items and for overlays", () => {
    const ask = (item: InboxItem): string =>
      item.kind === "question"
        ? item.question.text
        : item.kind === "blocked"
          ? item.blocked.reason
          : item.why;
    const base = (template: WorkflowTemplate): string | undefined =>
      "extends" in template ? template.extends : undefined;
    expect(typeof ask).toBe("function");
    expect(
      base({
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "web.issue-to-pr", version: 3 },
        extends: "dev.issue-to-pr@7",
        spec: { stages: [{ id: "implement", gates: { add: ["visual"] } }] },
      }),
    ).toBe("dev.issue-to-pr@7");
  });
});

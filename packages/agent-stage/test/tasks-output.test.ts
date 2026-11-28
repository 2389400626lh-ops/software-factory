/**
 * The `factory/tasks` output (P2-40b): an agent stage may be asked for a task list, the input of a
 * `spawn` stage. `planOutputs` plans it as a JSON file in `.factory-out/`, `checkTasks` says what
 * is wrong with a parsed list in sentences the agent can act on, and `tasksJson` is the list as
 * the artifact stores it.
 */
import { describe, expect, it } from "vitest";
import { checkTasks, planOutputs, tasksJson } from "../src/outputs.ts";

describe("planOutputs", () => {
  it("accepts a factory/tasks output as a JSON file, beside the stage's other outputs", () => {
    expect(
      planOutputs([
        { name: "spec", type: "text/spec" },
        { name: "tasks", type: "factory/tasks" },
        { name: "change", type: "git/change" },
      ]),
    ).toEqual({
      ok: true,
      value: [
        {
          name: "spec",
          type: "text/spec",
          kind: "text",
          file: ".factory-out/spec.md",
          mediaType: "text/markdown; charset=utf-8",
        },
        {
          name: "tasks",
          type: "factory/tasks",
          kind: "text",
          format: "tasks",
          file: ".factory-out/tasks.json",
          mediaType: "application/json",
          maxBytes: 256 * 1024,
        },
        { name: "change", type: "git/change", kind: "change" },
      ],
    });
  });

  it("still refuses a type no agent stage produces, and names the ones it does", () => {
    const refused = planOutputs([{ name: "report", type: "evidence/bundle" }]);
    expect(refused).toMatchObject({ ok: false, error: { code: "unsupported_output" } });
    expect(refused.ok ? "" : refused.error.message).toContain("factory/tasks");
  });
});

describe("checkTasks", () => {
  const list = {
    tasks: [
      { id: "schema", title: "Add the settings table" },
      { id: "api", title: "Serve the settings", dependsOn: ["schema"], params: { area: "api" } },
    ],
  };

  it("accepts a list whose tasks name each other in order", () => {
    expect(checkTasks(list)).toEqual({ ok: true, value: list.tasks });
  });

  it("says what is wrong, for the agent to fix in its next turn", () => {
    const problems = (value: unknown) => {
      const r = checkTasks(value);
      return r.ok ? [] : r.problems;
    };
    for (const notAnObject of [null, "tasks", 3, [list.tasks]])
      expect(problems(notAnObject)).toEqual([
        'the file must hold one JSON object with a "tasks" array',
      ]);
    expect(problems({})[0]).toContain("tasks");
    expect(problems({ tasks: [] })).toHaveLength(1);
    expect(problems({ tasks: [{ id: "a", title: "" }] })[0]).toContain("/tasks/0/title");
    expect(
      problems({
        tasks: [
          { id: "a", title: "One", dependsOn: ["b"] },
          { id: "b", title: "Two", dependsOn: ["a"] },
        ],
      }),
    ).toEqual(["the tasks depend on each other in a cycle: a → b → a"]);
    expect(problems({ tasks: [{ id: "a", title: "One", dependsOn: ["z"] }] })).toEqual([
      "task a depends on z, which isn't a task",
    ]);
    // More than any spawn stage may ever create.
    const many = { tasks: Array.from({ length: 51 }, (_, i) => ({ id: `t${i}`, title: "x" })) };
    expect(problems(many)).toHaveLength(1);
  });
});

describe("tasksJson", () => {
  it("stores the schema's fields in a fixed order, and reads back as the same list", () => {
    const tasks = [
      { title: "Serve the settings", id: "api", params: { area: "api" }, dependsOn: ["docs"] },
      { labels: ["docs"], body: "Under docs/.", title: "Document it", id: "docs" },
    ];
    const text = tasksJson(tasks);
    expect(text.endsWith("\n")).toBe(true);
    expect(Object.keys(JSON.parse(text).tasks[0])).toEqual(["id", "title", "dependsOn", "params"]);
    expect(Object.keys(JSON.parse(text).tasks[1])).toEqual(["id", "title", "body", "labels"]);
    expect(checkTasks(JSON.parse(text))).toEqual({ ok: true, value: JSON.parse(text).tasks });
  });
});

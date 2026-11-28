/**
 * The `factory/tasks` output (P2-40b): an agent stage may be asked for a task list, the input of a
 * `spawn` stage. `planOutputs` plans it as a JSON file in `.factory-out/`, `checkTasks` says what
 * is wrong with a parsed list in sentences the agent can act on, and `tasksJson` is the list as
 * the artifact stores it.
 */
import { TASKS_BYTES, taskListJson } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { checkTasks, planOutputs, storedTasks, tasksJson } from "../src/outputs.ts";
import { boundaryTasks, expandingTasks } from "./support.ts";

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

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

describe("a task list as stored, within what the coordinator reads (P2-F81)", () => {
  it("stores the boundary case on one line: within the limit as written, past it once indented", () => {
    // P2-R1b finding 6: 14 tasks, 262,000 bytes as the agent wrote them, which pass the size
    // check on the file; indented with two spaces they are 262,485, past the 262,144 the
    // coordinator reads of a task list, so the list it accepted from collection was unreadable.
    const tasks = boundaryTasks();
    expect(tasks).toHaveLength(14);
    expect(bytes(JSON.stringify({ tasks }))).toBe(262_000);
    expect(bytes(taskListJson(tasks))).toBe(262_485);
    expect(TASKS_BYTES).toBe(262_144);
    expect(checkTasks({ tasks })).toEqual({ ok: true, value: tasks });
    const stored = tasksJson(tasks);
    expect(bytes(stored)).toBeLessThanOrEqual(TASKS_BYTES);
    expect(bytes(stored)).toBe(262_001);
    expect(stored.endsWith("\n")).toBe(true);
    // The same list, its fields in the same order.
    expect(JSON.parse(stored)).toEqual({ tasks });
    expect(JSON.parse(stored)).toEqual(JSON.parse(taskListJson(tasks)));
    expect(Object.keys(JSON.parse(stored).tasks[0])).toEqual(["id", "title", "body"]);
    expect(storedTasks(tasks)).toEqual({ ok: true, value: stored });
  });

  it("keeps the indented form wherever it fits, to the byte", () => {
    // The largest body that still fits indented, and one character more.
    const list = (fill: number) => [{ id: "a", title: "One", body: "x".repeat(fill) }];
    const room = TASKS_BYTES - bytes(taskListJson(list(0)));
    const fits = list(Math.min(room, 20_000));
    expect(tasksJson(fits)).toBe(taskListJson(fits));
    const tasks = boundaryTasks();
    // Shortened until the indented list is exactly the limit: still indented.
    const last = tasks[13] as { body: string };
    last.body = last.body.slice(0, last.body.length - (262_485 - TASKS_BYTES));
    expect(bytes(taskListJson(tasks))).toBe(TASKS_BYTES);
    expect(tasksJson(tasks)).toBe(taskListJson(tasks));
    last.body += "x";
    expect(bytes(taskListJson(tasks))).toBe(TASKS_BYTES + 1);
    expect(tasksJson(tasks)).toBe(`${JSON.stringify({ tasks })}\n`);
  });

  it("counts UTF-8 bytes, not characters", () => {
    // 13,200 three-byte characters a task: within the schema's 20,000 characters each, and
    // 277,200 bytes of bodies in all.
    const tasks = Array.from({ length: 7 }, (_, i) => ({
      id: `t${i}`,
      title: "Übersicht",
      body: "語".repeat(13_200),
    }));
    expect(tasksJson(tasks).length).toBeLessThan(TASKS_BYTES);
    expect(bytes(tasksJson(tasks))).toBeGreaterThan(TASKS_BYTES);
    const refused = storedTasks(tasks);
    expect(refused.ok).toBe(false);
  });

  it("refuses a list that is too large even on one line, in a sentence the agent can act on", () => {
    // A file within the limit can still store larger: `1e20` is four bytes as written, and
    // twenty-one as JSON stores the number.
    const { tasks, written } = expandingTasks();
    expect(bytes(written)).toBe(262_080);
    expect(bytes(written)).toBeLessThanOrEqual(TASKS_BYTES);
    expect(checkTasks(JSON.parse(written))).toEqual({ ok: true, value: tasks });
    expect(bytes(tasksJson(tasks))).toBe(262_319);
    expect(storedTasks(tasks)).toEqual({
      ok: false,
      problems: [
        "the task list is 262319 bytes as it is stored (JSON on one line), and at most 262144 are read: shorten it (fewer tasks, or shorter titles, bodies and params)",
      ],
    });
  });
});

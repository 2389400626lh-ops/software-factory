/**
 * The effective configuration (src/effective.ts): every value is attributed to the file and
 * position that really writes it. The check is independent of the code under test: each YAML
 * file is parsed again here, and the scalar at the attributed line and column must be the value.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { isMap, isScalar, isSeq, LineCounter, parseDocument } from "yaml";
import {
  deepEqual,
  type EffectiveConfig,
  effectiveConfig,
  flatten,
  identityOf,
  type Leaf,
  listMode,
  type Origin,
  pointerOf,
  usersOf,
} from "../src/effective.ts";
import { loadWorkspace } from "../src/workspace.ts";
import { type Files, type TempRepo, tempRepo } from "./repos.ts";

const repos: TempRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

function load(files: Files): { config: EffectiveConfig; dir: string } {
  const repo = tempRepo(files);
  repos.push(repo);
  return { config: effectiveConfig(loadWorkspace(join(repo.dir, ".factory"))), dir: repo.dir };
}

/** Every scalar in a YAML file, by `line:column` of where it starts. */
function scalarsByPosition(text: string): Map<string, unknown> {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  const out = new Map<string, unknown>();
  const walk = (node: unknown) => {
    if (isMap(node)) for (const pair of node.items) walk(pair.value);
    else if (isSeq(node)) for (const item of node.items) walk(item);
    else if (isScalar(node) && node.range) {
      const pos = lineCounter.linePos(node.range[0]);
      out.set(`${pos.line}:${pos.col}`, node.value);
    }
  };
  walk(doc.contents);
  return out;
}

/** Checks every scalar leaf of every document against the file it is attributed to. */
function expectAttributionsToBeTrue(config: EffectiveConfig, projectDir: string): number {
  const cache = new Map<string, Map<string, unknown>>();
  let checked = 0;
  for (const doc of config.docs)
    for (const leaf of doc.leaves) {
      const { origin } = leaf;
      expect(origin.file, `${doc.id} ${leaf.key}`).not.toBeNull();
      if (typeof leaf.value === "object" && leaf.value !== null) continue; // {} or []
      const file = origin.file as string;
      let scalars = cache.get(file);
      if (!scalars) {
        scalars = scalarsByPosition(readFileSync(join(projectDir, file), "utf8"));
        cache.set(file, scalars);
      }
      const at = `${origin.line}:${origin.column}`;
      expect(scalars.has(at), `${doc.id} ${leaf.key}: nothing at ${file}:${at}`).toBe(true);
      expect(scalars.get(at), `${doc.id} ${leaf.key} at ${file}:${at}`).toEqual(leaf.value);
      checked++;
    }
  return checked;
}

const FACTORY = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme, description: The factory. }
spec:
  intake:
    sources:
      - { id: issues, type: github.issue_labeled, filter: { label: factory }, workflow: app.flow }
  pools: { local: { providers: [{ type: docker, isolation: container }] } }
  routing: [{ default: local }]
  defaults: { runner: default, permissions: read_only }
`;
const RUNNER = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  environment: { image: "img:1" }
  verify_commands: { test: "make test" }
`;
const BIG_RUNNER = RUNNER.replace("name: default", "name: big").replace("img:1", "img:big");
const LINT_GATE = `apiVersion: factory/v1beta1
kind: Gate
metadata: { name: lint }
spec: { kind: command, run: "make lint", enforcement: soft_mandatory }
`;
const POLICY = `apiVersion: factory/v1beta1
kind: ApprovalPolicy
metadata: { name: owners }
spec: { approvers: { resolver: codeowners }, count: 1, binds_to: [change] }
`;
const PROFILE = `apiVersion: factory/v1beta1
kind: TaskProfile
metadata: { name: small }
spec: { context: { budget_tokens: 4000 } }
`;
/** The root template. */
const BASE = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: base.flow, version: 2, domain: software }
spec:
  defaults: { permissions: read_only }
  artifacts:
    change: { type: git/pull_request }
  gates:
    tests: { kind: command, run: "make test", enforcement: hard_mandatory }
    review: { kind: llm_judge, rubric: rubrics/code.md, enforcement: advisory }
  stages:
    - id: implement
      kind: agent
      profile: small
      outputs: [change]
      gates: [tests, lint, review]
      on_gate_fail: { feedback_to: implement }
    - { id: approve, kind: approval, policy: owners }
    - { id: merge, kind: effect, effector: github.merge_pull_request }
`;
/** Extends the root: patches a gate field, edits a stage's list, adds a stage. */
const MIDDLE = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: team.flow, version: 1 }
extends: base.flow@2
spec:
  gates:
    tests: { run: "make test-all", timeout: 20m }
    smoke: { kind: command, run: "make smoke", enforcement: soft_mandatory }
  stages:
    - { id: implement, gates: { add: [smoke], remove: [review] } }
    - { id: canary, kind: gate, gates: [smoke], runner: big }
`;
/** Extends the middle: replaces a list, removes what the middle added, overrides a scalar. */
const TOP = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: app.flow, version: 5 }
extends: team.flow@1
spec:
  defaults: { permissions: workspace_write }
  stages:
    - { id: implement, outputs: [change], gates: { remove: [lint] }, profile: small }
    - { id: canary, gates: [tests] }
  gates:
    smoke: { enforcement: advisory }
`;
const CHAIN: Files = {
  ".factory/factory.yaml": FACTORY,
  ".factory/runners/default.yaml": RUNNER,
  ".factory/runners/big.yaml": BIG_RUNNER,
  ".factory/gates/lint.yaml": LINT_GATE,
  ".factory/approvals/owners.yaml": POLICY,
  ".factory/profiles/small.yaml": PROFILE,
  ".factory/rubrics/code.md": "# Rubric\n",
  ".factory/workflows/base.flow.yaml": BASE,
  ".factory/workflows/team.flow.yaml": MIDDLE,
  ".factory/workflows/app.flow.yaml": TOP,
};

const leafOf = (config: EffectiveConfig, id: string, key: string, value?: unknown): Leaf => {
  const doc = config.docs.find((d) => d.id === id);
  const leaf = doc?.leaves.find(
    (l) => l.key === key && (value === undefined || l.value === value),
  );
  if (!leaf) throw new Error(`no leaf ${key} in ${id}`);
  return leaf;
};
const from = (o: Origin) => `${o.role} ${o.source}`;

describe("effectiveConfig", () => {
  it("merges a three-level extends chain and attributes each value to the file that wrote it", () => {
    const { config, dir } = load(CHAIN);
    expect(config.skipped).toEqual([]);
    expect(config.docs.map((d) => d.id)).toEqual([
      "Factory acme",
      "WorkflowTemplate app.flow@5",
      "WorkflowTemplate base.flow@2",
      "WorkflowTemplate team.flow@1",
      "Gate lint",
      "ApprovalPolicy owners",
      "TaskProfile small",
      "Runner big",
      "Runner default",
    ]);
    const app = "WorkflowTemplate app.flow@5";
    const doc = config.docs.find((d) => d.id === app);
    expect(doc?.complete).toBe(true);
    expect(doc?.chain.map((c) => `${c.role} ${c.source}`)).toEqual([
      "base base.flow@2",
      "base team.flow@1",
      "own app.flow@5",
    ]);

    // A scalar: the last file that writes it.
    expect(from(leafOf(config, app, "spec.defaults.permissions").origin)).toBe("own app.flow@5");
    expect(from(leafOf(config, app, "spec.gates.tests.run").origin)).toBe("base team.flow@1");
    expect(leafOf(config, app, "spec.gates.tests.run").value).toBe("make test-all");
    expect(from(leafOf(config, app, "spec.gates.tests.kind").origin)).toBe("base base.flow@2");
    expect(from(leafOf(config, app, "spec.gates.smoke.kind").origin)).toBe("base team.flow@1");
    expect(from(leafOf(config, app, "spec.gates.smoke.enforcement").origin)).toBe(
      "own app.flow@5",
    );
    // A stage's id: the file that introduced the stage, even when later files patch it.
    expect(from(leafOf(config, app, "spec.stages[implement].id").origin)).toBe(
      "base base.flow@2",
    );
    expect(from(leafOf(config, app, "spec.stages[canary].id").origin)).toBe("base team.flow@1");
    expect(from(leafOf(config, app, "spec.stages[canary].runner").origin)).toBe(
      "base team.flow@1",
    );
    // List items: `tests` from the root's plain list, `smoke` from the middle's `add`; `review`
    // and `lint` were removed on the way and are gone.
    const gates = doc?.leaves.filter((l) => l.key === "spec.stages[implement].gates[]") ?? [];
    expect(gates.map((l) => `${l.value} ${from(l.origin)}`)).toEqual([
      "tests base base.flow@2",
      "smoke base team.flow@1",
    ]);
    // A plain list in a later file replaces the whole list.
    expect(from(leafOf(config, app, "spec.stages[canary].gates[]", "tests").origin)).toBe(
      "own app.flow@5",
    );
    expect(from(leafOf(config, app, "spec.stages[implement].outputs[]", "change").origin)).toBe(
      "own app.flow@5",
    );

    expect(expectAttributionsToBeTrue(config, dir)).toBeGreaterThan(80);
  });

  it("attributes every value of the checked-in fixtures and examples truthfully", () => {
    const root = join(import.meta.dirname, "..", "..", "..");
    for (const project of [
      join(import.meta.dirname, "fixtures", "valid-extends"),
      join(import.meta.dirname, "fixtures", "valid-minimal"),
      join(import.meta.dirname, "fixtures", "valid-warnings"),
    ]) {
      const config = effectiveConfig(loadWorkspace(join(project, ".factory")));
      expect(expectAttributionsToBeTrue(config, project)).toBeGreaterThan(5);
    }
    // examples/ is itself laid out as a `.factory` directory; display paths start `examples/`.
    const examples = effectiveConfig(loadWorkspace(join(root, "examples")));
    expect(expectAttributionsToBeTrue(examples, root)).toBeGreaterThan(300);
  });

  it("names leaves by stage id and treats lists of distinct scalars as sets", () => {
    const { config } = load(CHAIN);
    const doc = config.docs.find((d) => d.id === "WorkflowTemplate base.flow@2");
    expect(doc?.orders.get("spec.stages")).toEqual(["implement", "approve", "merge"]);
    expect(doc?.orders.get("spec.stages[implement].gates")).toEqual([
      '"tests"',
      '"lint"',
      '"review"',
    ]);
    const item = leafOf(config, "WorkflowTemplate base.flow@2", "spec.stages[implement].gates[]");
    expect(item.item).toBe(true);
    expect(identityOf(item)).toBe('spec.stages[implement].gates[]="tests"');
    expect(pointerOf(item)).toBe("/spec/stages/0/gates/0");
    // metadata.name and version identify the document; only what describes it is a value.
    expect(doc?.leaves.some((l) => l.key === "metadata.name")).toBe(false);
    expect(leafOf(config, "WorkflowTemplate base.flow@2", "metadata.domain").value).toBe(
      "software",
    );
    expect(
      config.docs.find((d) => d.id === "Gate lint")?.leaves.some((l) => l.path[0] === "metadata"),
    ).toBe(false);
  });

  it("marks a workflow whose base isn't available as incomplete, with its own values only", () => {
    const { config, dir } = load({
      ...CHAIN,
      ".factory/workflows/app.flow.yaml": TOP.replace("team.flow@1", "pack.flow@9"),
    });
    const doc = config.docs.find((d) => d.id === "WorkflowTemplate app.flow@5");
    expect(doc?.complete).toBe(false);
    expect(doc?.chain).toHaveLength(1);
    expect(doc?.leaves.every((l) => l.origin.role === "own")).toBe(true);
    expectAttributionsToBeTrue(config, dir);
  });

  it("skips files that hold no usable document and lists them", () => {
    const { config } = load({
      ...CHAIN,
      ".factory/gates/broken.yaml": "kind: Gate\n  bad: [",
      ".factory/gates/wrong_kind.yaml": LINT_GATE.replace("kind: Gate", "kind: Runner"),
      ".factory/gates/list.yaml": "- a\n- b\n",
      ".factory/gates/twin.yaml": LINT_GATE,
    });
    expect(config.skipped).toEqual([
      ".factory/gates/broken.yaml",
      ".factory/gates/list.yaml",
      ".factory/gates/twin.yaml",
      ".factory/gates/wrong_kind.yaml",
    ]);
    expect(config.docs.filter((d) => d.kind === "Gate").map((d) => d.file)).toEqual([
      ".factory/gates/lint.yaml",
    ]);
  });

  it("says which workflows use a gate, a policy, a profile or a runner", () => {
    const { config } = load(CHAIN);
    const users = (id: string) => {
      const doc = config.docs.find((d) => d.id === id);
      if (!doc) throw new Error(id);
      return usersOf(config, doc);
    };
    // app.flow removed `lint` from the stage; the other two still run it.
    expect(users("Gate lint")).toEqual([
      "base.flow@2 (stage implement)",
      "team.flow@1 (stage implement)",
    ]);
    expect(users("ApprovalPolicy owners")).toEqual([
      "app.flow@5 (stage approve)",
      "base.flow@2 (stage approve)",
      "team.flow@1 (stage approve)",
    ]);
    expect(users("TaskProfile small")).toHaveLength(3);
    expect(users("Runner big")).toEqual(["app.flow@5 (stage canary)", "team.flow@1 (stage canary)"]);
    // The default runner reaches stages through factory.yaml's defaults.
    expect(users("Runner default")).toContain("app.flow@5 (stage implement)");
    expect(users("Runner default")).not.toContain("app.flow@5 (stage canary)");
  });
});

describe("flatten", () => {
  const NOWHERE: Origin = {
    layer: "repo",
    role: "own",
    file: null,
    line: null,
    column: null,
    source: null,
  };
  const leaf = fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null));
  const json = fc.letrec((tie) => ({
    value: fc.oneof(
      { depthSize: "small" },
      leaf,
      fc.array(tie("value"), { maxLength: 4 }),
      fc.dictionary(fc.string({ minLength: 1, maxLength: 6 }), tie("value"), { maxKeys: 4 }),
    ),
  })).value;

  it("visits every leaf once, and each path leads back to its value", () => {
    fc.assert(
      fc.property(json, (value) => {
        const { leaves } = flatten(value, () => NOWHERE);
        const paths = new Set<string>();
        for (const l of leaves) {
          let cur: unknown = value;
          for (const seg of l.path) cur = (cur as Record<string | number, unknown>)[seg];
          expect(deepEqual(cur, l.value)).toBe(true);
          paths.add(JSON.stringify(l.path));
        }
        expect(paths.size).toBe(leaves.length);
        // Identities are what plan matches on: unique within a document.
        expect(new Set(leaves.map(identityOf)).size).toBe(leaves.length);
      }),
      { numRuns: 300 },
    );
  });

  it("compares lists by id, by value or by position", () => {
    expect(listMode([{ id: "a" }, { id: "b" }])).toBe("id");
    expect(listMode([{ id: "a" }, { id: "a" }])).toBe("index");
    expect(listMode(["a", "b", 3])).toBe("value");
    expect(listMode(["a", "a"])).toBe("index");
    expect(listMode([{ when: "x" }])).toBe("index");
    expect(listMode([])).toBe("index");
    const { leaves } = flatten({ "odd key": [{ id: "s", v: [] }], e: {} }, () => NOWHERE);
    expect(leaves.map((l) => l.key)).toEqual(['["odd key"][s].id', '["odd key"][s].v', "e"]);
  });
});

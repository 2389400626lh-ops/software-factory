/**
 * P2-F80 (P2-R1b 5): a qualified reference (`<stage>.<output>`) names what that stage produced,
 * even when its content repeats the run's current version. The run records one version per
 * content, so the later stage has no version of its own; `RunView.produced` keeps each stage's
 * output by hash, apart from that deduplication.
 *
 * Here `polish` submits the very change `make` did (it made no commit of its own), and a gate
 * stage checks `polish.change`. The spawn stage's task lists are covered in spawn.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  type AgentStageExecutor,
  type FactoryDocument,
  gitChangeHash,
  memoryBlobStore,
  memoryStore,
  scriptedExecutor,
  sha256Hex,
} from "../src/index.ts";
import { reviewer, setup } from "./fixture.ts";

const flow: FactoryDocument = {
  file: ".factory/workflows/acme.polish.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.polish", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        { id: "make", kind: "agent", permissions: "workspace_write", outputs: ["change"] },
        { id: "polish", kind: "agent", permissions: "workspace_write", outputs: ["change"] },
        // A person's approval between them, so a restart can come before the gate stage starts.
        { id: "review", kind: "approval", policy: "review" },
        { id: "check", kind: "gate", gates: ["secrets"], input: "polish.change" },
        { id: "ship", kind: "effect", effector: "github.open_pull_request", input: "change" },
      ],
      approvals: { review: { approvers: { static: ["user:reviewer"] }, binds_to: "change" } },
      gates: { secrets: { kind: "builtin.secret_scan", enforcement: "hard_mandatory" } },
    },
  },
};

/** The scripted executor, but `polish` submits `make`'s commit again, on its own branch. */
function samePolish(blobs: ReturnType<typeof memoryBlobStore>): AgentStageExecutor {
  const inner = scriptedExecutor({ blobs });
  return {
    async run(req, hooks) {
      const out = await inner.run(req, hooks);
      if (out.kind !== "submitted" || req.stage.id !== "polish") return out;
      const artifacts = out.artifacts.map((a) => {
        if (a.type !== "git/change" || !a.git) return a;
        const git = { ...a.git, headSha: sha256Hex(`${req.runId}:make:1`).slice(0, 40) };
        return { ...a, git, hash: gitChangeHash(git) };
      });
      return { ...out, artifacts };
    },
  };
}

async function world(shared?: {
  store: ReturnType<typeof memoryStore>;
  blobs: ReturnType<typeof memoryBlobStore>;
  clock: { now: number };
}) {
  const blobs = shared?.blobs ?? memoryBlobStore();
  return setup({
    docs: [flow],
    specsFrom: "acme.polish",
    blobs,
    ...(shared ? { store: shared.store, clock: shared.clock } : {}),
    scheduler: { executor: samePolish(blobs) },
  });
}

describe("a gate stage checks the change the stage it names produced (P2-R1b 5)", () => {
  it("resolves polish.change when polish submitted make's very change", async () => {
    const t = await world();
    const runId = await t.submit({ workflow: "acme.polish" });
    await t.drain();
    const v = await t.view(runId);
    const change = v.artifacts.change;
    // One version, recorded by make; polish produced the same content.
    expect(v.versions.map((a) => a.stage.id)).toEqual(["make"]);
    expect(v.produced?.polish?.change).toBe(change?.hash);
    expect((await t.decide(runId, "approve", reviewer)).ok).toBe(true);
    await t.drain();
    const after = await t.view(runId);
    expect(after.gateInputs?.check).toEqual({ name: "change", hash: change?.hash });
    const checked = t.gates.requests.filter((r) => r.stage.id === "check");
    expect(checked.map((r) => r.change.hash)).toEqual([change?.hash]);
    expect(after.status).toBe("succeeded");
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("resolves it in a new process, from the stored run", async () => {
    const shared = {
      store: memoryStore(),
      blobs: memoryBlobStore(),
      clock: { now: Date.parse("2026-11-27T12:00:00.000Z") },
    };
    const first = await world(shared);
    const runId = await first.submit({ workflow: "acme.polish" });
    await first.drain();
    const hash = (await first.view(runId)).artifacts.change?.hash;
    expect((await first.view(runId)).current).toMatchObject({ kind: "approval" });

    // A new process: the gate stage starts there, after the approval.
    const second = await world(shared);
    expect((await second.decide(runId, "approve", reviewer)).ok).toBe(true);
    await second.drain();
    const checked = second.gates.requests.filter((r) => r.stage.id === "check");
    expect(checked.map((r) => r.change.hash)).toEqual([hash]);
    expect((await second.view(runId)).status).toBe("succeeded");
    expect((await second.checkLog()).matches).toBe(true);
  });
});

describe("qualified agent inputs", () => {
  for (const equal of [false, true]) {
    it(`reads the named producer after another stage overwrites its ${equal ? "deduplicated" : "distinct"} output`, async () => {
      const consume = {
        id: "consume",
        kind: "agent",
        inputs: [equal ? "polish.change" : "make.change"],
        outputs: ["notes"],
      };
      const docs: FactoryDocument[] = [
        {
          file: ".factory/workflows/inputs.yaml",
          data: {
            apiVersion: "factory/v1beta1",
            kind: "WorkflowTemplate",
            metadata: { name: "acme.inputs", version: 1 },
            spec: {
              artifacts: { change: { type: "git/change" }, notes: { type: "doc/markdown" } },
              stages: [
                { id: "make", kind: "agent", outputs: ["change"] },
                { id: "polish", kind: "agent", outputs: ["change"] },
                ...(equal ? [{ id: "overwrite", kind: "agent", outputs: ["change"] }] : []),
                consume,
              ],
            },
          },
        },
      ];
      const blobs = memoryBlobStore();
      const inner = equal ? samePolish(blobs) : scriptedExecutor({ blobs });
      const inputs: string[][] = [];
      const t = await setup({
        docs,
        blobs,
        scheduler: {
          executor: {
            run(req, hooks) {
              if (req.stage.id === "consume") inputs.push(req.inputs.map((a) => a.hash));
              return inner.run(req, hooks);
            },
          },
        },
      });
      const runId = await t.submit({ workflow: "acme.inputs" });
      await t.drain();
      const v = await t.view(runId);
      const first = v.versions.find((a) => a.name === "change" && a.stage.id === "make");
      expect(first?.hash).toBeDefined();
      expect(v.artifacts.change?.hash).not.toBe(first?.hash);
      if (equal) expect(v.versions.some((a) => a.stage.id === "polish")).toBe(false);
      expect(inputs).toEqual([[first?.hash]]);
      const output = (await t.events(runId)).find(
        (e) =>
          e.type === "artifact.recorded" &&
          e.typeVersion === 1 &&
          e.payload.manifest.name === "notes",
      );
      expect(output).toMatchObject({ payload: { manifest: { derivedFrom: [first?.hash] } } });
      expect(v.status).toBe("succeeded");
    });
  }
});

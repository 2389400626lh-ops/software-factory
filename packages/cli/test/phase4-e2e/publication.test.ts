import { reproductionInput } from "@agentrail/effectors";
import {
  canonical,
  digestOf,
  type Effector,
  type FactoryDocument,
  type HandoffAuthority,
  memoryBlobStore,
  type SchedulerOptions,
} from "@agentrail/workflow";
import { expect, it } from "vitest";
import { start, user } from "./stack.ts";
import { compile, install } from "./workspace.ts";

it("denies Bitbucket, Linear and GitHub publication from spawned restricted dev children", async () => {
  const w = await install();
  const effectors: Effector[] = [
    "bitbucket.open_pull_request",
    "linear.create_issue",
    "github.open_pull_request",
  ].map((name) => ({
    name,
    requiresApproval: false,
    guarantee: "idempotent",
    apply: async () => {
      throw Error("Restricted effect escaped its release gate");
    },
  }));
  const docs: FactoryDocument[] = [...w.docs];
  const derivative = { steps: ["Use the fixture checkout"], expected: "Healthy response" };
  const bytes = new TextEncoder().encode(canonical(derivative)),
    hash = digestOf(derivative),
    sourceHash = digestOf("incident");
  const binding = {
    name: reproductionInput.name,
    type: reproductionInput.type,
    schemaDigest: reproductionInput.schemaDigest,
    classification: "restricted" as const,
    sizeBytes: bytes.length,
    hash,
    sourceHash,
    secretScan: { result: "pass" as const, evidenceHash: digestOf("recorded scan") },
    sanitizationApprovalId: "fixture-release",
  };
  const decl = { type: binding.type, schema_digest: binding.schemaDigest };
  function add(name: string, spec: unknown) {
    docs.push({
      file: name + ".yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name, version: 1 },
        spec,
      },
    });
  }
  for (const e of effectors) {
    const forge = e.name.split(".")[0];
    add("sre." + forge, {
      artifacts: { reproduction: { ...decl, sensitivity: "restricted" } },
      stages: [
        { id: "sanitize", kind: "agent", agent: "plan", outputs: ["reproduction"] },
        {
          id: "fix",
          kind: "spawn",
          template: "dev." + forge + "@1",
          inputs: ["sanitize.reproduction"],
        },
      ],
    });
    add("dev." + forge, {
      inputs: { reproduction: decl },
      artifacts: { text: { type: "text/plain" } },
      stages: [
        { id: "write", kind: "agent", agent: "implement", outputs: ["text"] },
        { id: "publish", kind: "effect", effector: e.name, input: "text" },
      ],
    });
  }
  const factory = await compile(w.dir, docs);
  if (!factory.ok) throw Error(JSON.stringify(factory.error));
  const authority: HandoffAuthority = {
    inspect: (_s, _input, requested) =>
      requested === hash
        ? {
            binding,
            sourceClassification: "restricted",
            callerCanRead: true,
            childCanRead: true,
            sameTenantAndTeam: true,
            retained: true,
            restrictedOutputsEnforced: true,
            validated: { hash, schemaDigest: binding.schemaDigest, redacted: true },
            scan: { hash, ...binding.secretScan },
            approval: {
              id: binding.sanitizationApprovalId,
              actor: user("oncall"),
              sourceHash,
              derivativeHash: hash,
              canReadSource: true,
            },
          }
        : undefined,
    read: async () => bytes,
  };
  const sent: string[] = [],
    prepared: string[] = [];
  const publication: NonNullable<SchedulerOptions["restrictedPublication"]> = {
    prepare: async (req) => {
      prepared.push(req.effect);
      return {
        bytes: new TextEncoder().encode("Fixture publication"),
        destination: req.effect,
        submit: async () => {
          sent.push(req.effect);
          return { ok: true, result: {} };
        },
      };
    },
    decision: async () => undefined,
  };
  const stack = await start({
    ...w,
    factory: factory.value,
    blobs: memoryBlobStore(),
    clock: { now: Date.UTC(2026, 11, 1) },
    domains: {},
    output: (_r, a) => (a.name === "reproduction" ? derivative : undefined),
    effectors,
    engine: { handoffs: authority },
    scheduler: { restrictedPublication: publication },
  });
  try {
    for (const e of effectors) {
      const id = await stack.submit("sre." + e.name.split(".")[0]);
      await stack.scheduler.drain();
      const events = await stack.history();
      const fx = events
        .filter((ev) => ev.type === "effect.failed")
        .find((ev) => ev.payload.effect === e.name);
      expect(fx?.payload.error.code).toBe("publication_refused");
      const child = await stack.engine.view(fx!.payload.runId);
      expect(child?.workItem.parent?.runId).toBe(id);
      expect(child?.inputs?.[0]?.classification).toBe("restricted");
    }
    expect(prepared).toEqual(effectors.map((e) => e.name));
    expect(sent).toEqual([]);
  } finally {
    await stack.close();
    await w.close();
  }
});

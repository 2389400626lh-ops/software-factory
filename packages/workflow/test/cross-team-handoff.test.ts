import { expect, it } from "vitest";
import {
  authorizeSpawnInputs,
  type DirectoryView,
  type FactoryDocument,
  type HandoffAuthority,
  hashBytes,
  memoryBlobStore,
  readSpawnInput,
  scriptedExecutor,
  spawnedIds,
  spawnKey,
} from "../src/index.ts";
import { setup } from "./fixture.ts";

const bytes = new TextEncoder().encode('{"ticket":"ACME-123"}');
const input = {
  ref: "publish.ticket",
  name: "ticket",
  type: "acme/ticket",
  sensitivity: "normal" as const,
  schemaDigest: hashBytes("schema"),
};
const scope = {
  parentRunId: "r_support",
  childRunId: "r_software",
  workflow: "acme.implement@1",
  caller: { kind: "user" as const, id: "pat" },
};
const binding = {
  name: input.name,
  type: input.type,
  schemaDigest: input.schemaDigest,
  hash: hashBytes(bytes),
  sourceHash: hashBytes("publication source"),
  sizeBytes: bytes.length,
  classification: "normal" as const,
  secretScan: { result: "pass" as const, evidenceHash: hashBytes("scan") },
};
const grant = {
  source: { tenantId: "acme", teamId: "support" },
  target: { tenantId: "acme", teamId: "software", repo: "acme/software" },
  authorized: true,
};
let crossTeam: typeof grant | undefined;
const authority: HandoffAuthority = {
  inspect: () => ({
    binding,
    sourceClassification: "normal",
    callerCanRead: true,
    childCanRead: true,
    sameTenantAndTeam: false,
    ...(crossTeam && { crossTeam }),
    retained: true,
    restrictedOutputsEnforced: false,
    validated: { hash: binding.hash, schemaDigest: binding.schemaDigest, redacted: true },
    scan: { hash: binding.hash, result: "pass", evidenceHash: binding.secretScan.evidenceHash },
  }),
  async read() {
    return bytes;
  },
};

it("admits a typed derivative with an explicit same-tenant cross-team grant", async () => {
  crossTeam = grant;
  expect(authorizeSpawnInputs(authority, scope, [input], () => binding)).toEqual({
    ok: true,
    value: [binding],
  });
  expect(await readSpawnInput(authority, scope, input, binding)).toEqual({
    ok: true,
    value: { ticket: "ACME-123" },
  });
});

it("denies cross-team access by default and on revocation", async () => {
  crossTeam = undefined;
  expect(authorizeSpawnInputs(authority, scope, [input], () => binding).ok).toBe(false);
  crossTeam = { ...grant, authorized: false };
  expect((await readSpawnInput(authority, scope, input, binding)).ok).toBe(false);
});

it("denies even a claimed grant across tenant boundaries", () => {
  crossTeam = { ...grant, target: { ...grant.target, tenantId: "outside" } };
  expect(authorizeSpawnInputs(authority, scope, [input], () => binding).ok).toBe(false);
});

function workflow(name: string, spec: unknown): FactoryDocument {
  return {
    file: `.factory/workflows/${name}.yaml`,
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name, version: 1 },
      spec,
    },
  };
}

async function spawnWithDirectory(ownsRepo: boolean) {
  const blobs = memoryBlobStore();
  const executor = scriptedExecutor({ blobs });
  const directory: DirectoryView = {
    mode: "team",
    resolve: () => scope.caller,
    aliases: (p) => [p],
    samePerson: (a, b) => a.kind === b.kind && a.id === b.id,
    user: () => undefined,
    roles: () => [],
    expand: () => undefined,
    can: () => false,
    owners: (repo) =>
      ownsRepo && repo === grant.target.repo
        ? [{ id: "software", members: ["lee"], repos: [repo] }]
        : [],
  };
  const workflowInput = { type: input.type, schema_digest: input.schemaDigest };
  return setup({
    blobs,
    docs: [
      workflow("acme.support", {
        artifacts: { ticket: workflowInput },
        stages: [
          { id: "publish", kind: "agent", outputs: ["ticket"] },
          { id: "handoff", kind: "spawn", template: "acme.implement", inputs: [input.ref] },
        ],
      }),
      workflow("acme.implement", {
        inputs: { ticket: workflowInput },
        artifacts: { spec: { type: "text/spec" } },
        stages: [{ id: "write", kind: "agent", outputs: ["spec"] }],
      }),
    ],
    engine: {
      handoffs: authority,
      directory: {
        domain: { accepts: () => false, projections: {}, decide: () => [] },
        view: () => directory,
      },
    },
    scheduler: {
      executor: {
        async run(req, hooks) {
          const result = await executor.run(req, hooks);
          if (result.kind !== "submitted") return result;
          for (const artifact of result.artifacts) {
            if (artifact.name !== "ticket") continue;
            artifact.hash = await blobs.put(bytes, "application/json");
            artifact.sizeBytes = bytes.length;
          }
          return result;
        },
      },
    },
  });
}

it("routes the child to the granted directory team's repository and carries provenance", async () => {
  crossTeam = grant;
  const t = await spawnWithDirectory(true);
  const parent = await t.submit({
    workflow: "acme.support",
    repo: "acme/support",
    requester: scope.caller,
  });
  await t.drain();
  const childId = spawnedIds(spawnKey(parent, "handoff", "handoff")).runId;
  expect(await t.view(childId)).toMatchObject({
    parentRunId: parent,
    workItem: { repo: "acme/software", parent: { runId: parent }, requester: scope.caller },
    groups: ["software"],
    inputs: [binding],
  });
  expect(await t.engine.readChildInput(childId, "ticket", scope.caller)).toMatchObject({
    ok: true,
  });
  crossTeam = { ...grant, target: { ...grant.target, repo: "acme/other" } };
  expect((await t.engine.readChildInput(childId, "ticket", scope.caller)).ok).toBe(false);
});

it("refuses to queue a child if the destination directory team does not own the repository", async () => {
  crossTeam = grant;
  const t = await spawnWithDirectory(false);
  const parent = await t.submit({ workflow: "acme.support", repo: "acme/support" });
  await t.drain();
  expect((await t.events()).filter((e) => e.type === "run.created")).toHaveLength(1);
  expect((await t.view(parent)).current).toMatchObject({
    kind: "blocked",
    reason: "policy_denied",
  });
});

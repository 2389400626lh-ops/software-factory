import type { ForgeChange, ForgeClient, ForgeIdentity } from "@agentrail/forges";
import { base, gitlabBinding, head, other } from "@agentrail/forges/testing";
import type { EffectRequest } from "@agentrail/workflow";
import { expect, it, vi } from "vitest";
import {
  type AzureDevOpsMergeIntent,
  createAzureDevOpsEffectors,
} from "../../src/azure-devops/index.ts";

const binding = { ...gitlabBinding, origin: "https://dev.azure.com", sourceId: "azure" };
const bot: ForgeIdentity = {
  kind: "azure_devops",
  origin: binding.origin,
  userId: "44444444-4444-4444-4444-444444444444",
  login: "factory",
};
const active: ForgeChange = {
  repoId: binding.repoId,
  number: 7,
  state: "open",
  sourceRepoId: binding.repoId,
  title: "Change",
  body: "",
  head,
  base,
  headRef: "topic",
  baseRef: "main",
  url: "https://dev.azure.com/contoso/pullrequest/7",
  draft: false,
  autoMerge: false,
  checks: "passed",
  approvals: [],
};
const signal = new AbortController().signal;

function request(operation: string, params: Record<string, unknown> = {}): EffectRequest {
  const hash = `sha256:${head}` as const;
  return {
    effect: `azure_devops.${operation}`,
    runId: "run",
    idempotencyKey: operation,
    stage: { id: operation } as EffectRequest["stage"],
    workItem: { title: "Change", repo: binding.repo } as EffectRequest["workItem"],
    change: {
      name: "change",
      type: "git/change",
      hash,
      sizeBytes: 1,
      git: {
        repo: binding.repo,
        ref: "refs/heads/topic",
        baseRef: "refs/heads/main",
        headSha: head,
        baseSha: base,
      },
    },
    approval: { approvalId: "approval", bindsTo: [{ name: "change", hash }] },
    params: { number: 7, ...params },
  };
}

function fixture() {
  let current = active;
  let destination = base;
  const notes: Awaited<ReturnType<ForgeClient["listComments"]>> = [];
  const staged = vi.fn(async () => ({ headSha: head }));
  const publishChangeStatus = vi.fn(async () => "8");
  const client = {
    kind: "azure_devops" as const,
    binding,
    guarantees: {
      openChange: "lookup",
      markReady: "idempotent",
      comment: "lookup",
      merge: "idempotent",
      revert: "lookup",
    } as const,
    statusGuarantee: "at_least_once" as const,
    readChange: async () => current,
    readChangeState: async () => current,
    findByHead: vi.fn(async (): Promise<ForgeChange[]> => []),
    listCommits: async () => [],
    listFiles: async () => [],
    reviews: async () => [],
    publishStatus: async () => "8",
    publishChangeStatus,
    readBranch: async (ref: string) => (ref === "main" ? destination : head),
    openChange: async () => active,
    listComments: async () => notes,
    comment: vi.fn(async (_key, body: string) => {
      notes.push({ id: 1, body, author: bot });
      throw Error("lost after comment");
    }),
    merge: vi.fn(async (): Promise<ForgeChange> => {
      destination = other;
      throw Error("lost after merge");
    }),
    revert: vi.fn(async (change) => ({ ...active, ...change, author: bot, number: 8 })),
  } satisfies ForgeClient & {
    readChangeState: ForgeClient["readChange"];
    publishChangeStatus: unknown;
  };
  const reservations = new Map<string, AzureDevOpsMergeIntent>();
  const mergeJournal = {
    has: async (intent: AzureDevOpsMergeIntent) => reservations.has(intent.key),
    reserve: vi.fn(async (intent: AzureDevOpsMergeIntent) => {
      if (reservations.has(intent.key)) return false;
      reservations.set(intent.key, intent);
      return true;
    }),
  };
  const get = (name: string, withJournal = true) => {
    const effector = createAzureDevOpsEffectors(client, {
      bot,
      authorizeMerge: async () => ({
        base: "provider_fenced",
        source: "durably_fenced_factory_only",
      }),
      prepareRevert: staged,
      ...(withJournal && { mergeJournal }),
    }).find((item) => item.name === `azure_devops.${name}`);
    if (!effector) throw Error("Missing effector");
    return effector;
  };
  return {
    client,
    get,
    mergeJournal,
    staged,
    setCurrent: (change: ForgeChange) => {
      current = change;
    },
  };
}

const mergePending = {
  ok: false,
  error: { code: "outcome_unknown" },
  retryable: true,
};

it("refuses a second merge after a lost reply and target advance until the PR proves the landed SHA", async () => {
  const fake = fixture();
  const effect = request("merge_pull_request");
  expect(await fake.get("merge_pull_request").apply(effect, signal)).toMatchObject(mergePending);
  fake.setCurrent({ ...active, base: other });
  expect(await fake.get("merge_pull_request").apply(effect, signal)).toMatchObject(mergePending);
  expect(fake.client.merge).toHaveBeenCalledTimes(1);

  fake.setCurrent({ ...active, state: "merged", landed: other });
  expect(await fake.get("merge_pull_request").apply(effect, signal)).toMatchObject(mergePending);
  fake.setCurrent({ ...active, base: other, state: "merged", landed: head });
  expect(await fake.get("merge_pull_request").apply(effect, signal)).toMatchObject({
    ok: true,
    result: { mergeSha: head },
  });
  expect(fake.client.merge).toHaveBeenCalledTimes(1);
});

it("uses the journal on restart after a lost reply even when the open PR and both refs are unchanged", async () => {
  const fake = fixture();
  const effect = request("merge_pull_request");
  let reservedAtDispatch = false;
  fake.client.merge.mockImplementation(async () => {
    reservedAtDispatch = fake.mergeJournal.reserve.mock.calls.length === 1;
    throw Error("lost completion reply before the PR changed");
  });
  expect(await fake.get("merge_pull_request").apply(effect, signal)).toMatchObject(mergePending);
  expect(reservedAtDispatch).toBe(true);
  expect(fake.mergeJournal.reserve).toHaveBeenCalledWith(
    expect.objectContaining({
      effectKey: effect.idempotencyKey,
      approvedHead: head,
      approvedBase: base,
    }),
    signal,
  );
  const restarted = fake.get("merge_pull_request");
  expect(await restarted.apply(effect, signal)).toMatchObject(mergePending);
  expect(fake.client.merge).toHaveBeenCalledTimes(1);
  expect(fake.mergeJournal.reserve).toHaveBeenCalledTimes(1);

  fake.setCurrent({ ...active, state: "merged", landed: head });
  expect(await restarted.apply(effect, signal)).toMatchObject({
    ok: true,
    result: { mergeSha: head },
  });
  expect(fake.client.merge).toHaveBeenCalledTimes(1);
});

it("returns retryable outcome_unknown for a queued completion and reconciles on restart", async () => {
  const fake = fixture();
  const effect = request("merge_pull_request");
  const queued = { ...active, autoMerge: true };
  fake.client.merge.mockResolvedValueOnce(queued);
  expect(await fake.get("merge_pull_request").apply(effect, signal)).toMatchObject(mergePending);

  fake.setCurrent(queued);
  const restarted = fake.get("merge_pull_request");
  expect(await restarted.apply(effect, signal)).toMatchObject(mergePending);
  fake.setCurrent({ ...active, state: "merged", landed: head });
  expect(await restarted.apply(effect, signal)).toMatchObject({
    ok: true,
    result: { mergeSha: head },
  });
  expect(fake.client.merge).toHaveBeenCalledTimes(1);
});

it("allows only one concurrent delivery to dispatch completion", async () => {
  const fake = fixture();
  const effect = request("merge_pull_request");
  fake.client.merge.mockResolvedValue(active);
  const results = await Promise.all([
    fake.get("merge_pull_request").apply(effect, signal),
    fake.get("merge_pull_request").apply(effect, signal),
  ]);
  expect(results).toMatchObject([mergePending, mergePending]);
  expect(fake.mergeJournal.reserve).toHaveBeenCalledTimes(2);
  expect(fake.client.merge).toHaveBeenCalledTimes(1);
});

it("requires a durable journal before dispatching a new completion", async () => {
  const fake = fixture();
  const effector = fake.get("merge_pull_request", false);
  expect(await effector.apply(request("merge_pull_request"), signal)).toMatchObject({
    ok: false,
    error: { code: "merge_policy" },
  });
  expect(fake.client.merge).not.toHaveBeenCalled();
});

it("reconciles a lost reply immediately when the completed PR proves the approved SHA", async () => {
  const fake = fixture();
  fake.client.merge.mockImplementationOnce(async () => {
    fake.setCurrent({ ...active, state: "merged", landed: head });
    throw Error("lost after confirmed merge");
  });
  expect(
    await fake.get("merge_pull_request").apply(request("merge_pull_request"), signal),
  ).toMatchObject({
    ok: true,
    result: { mergeSha: head },
  });
  expect(fake.client.merge).toHaveBeenCalledTimes(1);
});

it("recovers a bot-authored comment after a lost reply", async () => {
  const fake = fixture();
  const comment = request("comment", { body: "Changes verified" });
  expect(await fake.get("comment").apply(comment, signal)).toMatchObject({
    ok: false,
    retryable: true,
  });
  expect(await fake.get("comment").apply(comment, signal)).toMatchObject({
    ok: true,
    result: { commentId: 1 },
  });
  expect(fake.client.comment).toHaveBeenCalledTimes(1);
});

it("sends status with the pinned change and approved artifact SHA", async () => {
  const fake = fixture();
  expect(
    await fake
      .get("status")
      .apply(request("status", { state: "passed", name: "Build", url: active.url }), signal),
  ).toMatchObject({ ok: true, result: { statusId: "8" } });
  expect(fake.client.publishChangeStatus).toHaveBeenCalledWith(
    { repoId: binding.repoId, number: 7 },
    expect.objectContaining({ sha: head, state: "passed" }),
    signal,
  );
});

it("stages an inverse only for the confirmed landed commit and opens a revert PR", async () => {
  const fake = fixture();
  const effect = request("revert", { mergedCommit: head, baseSha: base });
  expect(await fake.get("revert").apply(effect, signal)).toMatchObject({ ok: false });
  expect(fake.staged).not.toHaveBeenCalled();
  fake.setCurrent({ ...active, state: "merged", landed: head });
  expect(await fake.get("revert").apply(effect, signal)).toMatchObject({
    ok: true,
    result: { number: 8 },
  });
  expect(fake.staged).toHaveBeenCalledWith(
    expect.objectContaining({ mergedCommit: head, baseSha: base }),
    signal,
  );
});

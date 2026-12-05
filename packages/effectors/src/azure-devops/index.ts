import {
  type ChangeKey,
  digest,
  effectMarker,
  type ForgeChange,
  type ForgeClient,
  type ForgeEffectorOptions,
  ForgeHttpError,
  type ForgeIdentity,
  type ForgeStatus,
  identityKey,
  type OpenChange,
} from "@agentrail/forges";
import type { EffectGuarantee, Effector, EffectRequest, EffectResult } from "@agentrail/workflow";

export type AzureDevOpsMergeIntent = {
  key: string;
  binding: ForgeClient["binding"];
  runId: string;
  effectKey: string;
  number: number;
  approvedHead: string;
  approvedBase: string;
  headRef: string;
  baseRef: string;
  artifactHash: string;
  approvalId: string;
  authority?: NonNullable<EffectRequest["authority"]>;
};

export type AzureDevOpsEffectorOptions = ForgeEffectorOptions & {
  /** Coordinator-owned. Look up by intent key and atomically persist a single reservation
   * under the live authority fence. Retain reservations across retries and restarts. */
  mergeJournal?: {
    has(intent: AzureDevOpsMergeIntent, signal: AbortSignal): Promise<boolean>;
    reserve(intent: AzureDevOpsMergeIntent, signal: AbortSignal): Promise<boolean>;
  };
};

type Client = ForgeClient & {
  readChangeState: ForgeClient["readChange"];
  publishChangeStatus(key: ChangeKey, status: ForgeStatus, signal?: AbortSignal): Promise<string>;
};
type Apply = (request: EffectRequest, signal: AbortSignal) => Promise<EffectResult>;

const failure = (code: string, message: string, retryable = false): EffectResult => ({
  ok: false,
  error: { code, message },
  retryable,
});
const unknownMerge = () =>
  failure("outcome_unknown", "Azure DevOps has not proved the approved merge landed", true);
const success = (change: ForgeChange, head = change.head): EffectResult => ({
  ok: true,
  externalUrl: change.url,
  result: {
    number: change.number,
    url: change.url,
    headSha: head,
    status: change.state,
    ...(change.landed && { mergeSha: change.landed }),
  },
});

function string(value: unknown) {
  if (typeof value !== "string" || !value) throw Error("Invalid Azure DevOps effect input");
  return value;
}
function sha(value: unknown) {
  const commit = string(value);
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error("Invalid Azure DevOps Git SHA");
  return commit;
}
const ref = (name: string) => string(name.replace(/^refs\/heads\//, ""));
const escapeMarker = (body: unknown) =>
  typeof body === "string"
    ? body.replaceAll("<!-- factory:effect ", "&lt;!-- factory:effect ")
    : "";
const marker = (request: EffectRequest) => effectMarker(request.runId, request.idempotencyKey);

export function createAzureDevOpsEffectors(
  client: Client,
  options: AzureDevOpsEffectorOptions,
): Effector[] {
  const { binding, guarantees } = client;
  if (
    client.kind !== "azure_devops" ||
    options.bot.kind !== "azure_devops" ||
    options.bot.origin !== binding.origin
  )
    throw Error("The effector bot must belong to the bound Azure DevOps forge");
  const bot = identityKey(options.bot);
  const pending = new Map<string, Promise<EffectResult>>();

  function keyFor(request: EffectRequest) {
    const descriptor = request.params.change ?? request.params.pullRequest;
    let number = request.params.number;
    if (descriptor !== undefined) {
      if (
        !descriptor ||
        typeof descriptor !== "object" ||
        !("number" in descriptor) ||
        ("repoId" in descriptor && descriptor.repoId !== binding.repoId)
      )
        throw Error("Invalid Azure DevOps change key");
      number = descriptor.number;
    }
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0)
      throw Error("Invalid Azure DevOps pull request number");
    return { number, repoId: binding.repoId };
  }

  function register(
    operation: string,
    guarantee: EffectGuarantee,
    apply: Apply,
    requiresApproval = false,
  ): Effector {
    const name = `azure_devops.${operation}`;
    return {
      name,
      guarantee,
      requiresApproval,
      async apply(request, signal) {
        if (request.effect !== name || !request.runId || !request.idempotencyKey)
          return failure("invalid_effect", "Invalid Azure DevOps effect request");
        if ((request.change?.git.repo ?? request.workItem.repo) !== binding.repo)
          return failure("invalid_repo", "The effect requires the bound Azure DevOps repository");
        const key = JSON.stringify([name, request.runId, request.idempotencyKey]);
        const previous = pending.get(key);
        const next = (async () => {
          await previous;
          if (signal.aborted) return failure("effect_aborted", "The effect was cancelled", true);
          return apply(request, signal);
        })().catch((error: unknown) => {
          const status = error instanceof ForgeHttpError ? error.status : undefined;
          return failure(
            "forge_request",
            "The Azure DevOps operation could not be verified",
            status === undefined || status >= 500 || status === 429,
          );
        });
        pending.set(key, next);
        try {
          return await next;
        } finally {
          if (pending.get(key) === next) pending.delete(key);
        }
      },
    };
  }

  function marked(body: string, author: ForgeIdentity | undefined, tag: string) {
    return (
      author &&
      identityKey(author) === bot &&
      (body.trimEnd() === tag || body.trimEnd().endsWith(`\n\n${tag}`))
    );
  }
  function matchRefs(change: ForgeChange, headRef: string, baseRef: string) {
    return (
      change.repoId === binding.repoId &&
      change.sourceRepoId === binding.repoId &&
      change.headRef === headRef &&
      change.baseRef === baseRef
    );
  }
  async function findOpening(headRef: string, baseRef: string, tag: string, signal: AbortSignal) {
    const matches = (await client.findByHead(headRef, signal)).filter(
      (change) => matchRefs(change, headRef, baseRef) && marked(change.body, change.author, tag),
    );
    if (matches.length > 1) throw Error("Ambiguous Azure DevOps effect marker");
    return matches[0];
  }
  function openingReceipt(change: ForgeChange, input: OpenChange, head: string, tag: string) {
    if (
      !matchRefs(change, input.headRef, input.baseRef) ||
      change.head !== head ||
      !marked(change.body, change.author, tag)
    )
      throw Error("Unexpected Azure DevOps opening receipt");
    return success(change);
  }

  const open = register("open_pull_request", guarantees.openChange, async (request, signal) => {
    const git = request.change?.git;
    if (!git) return failure("change_required", "Opening a pull request requires a Git artifact");
    const head = sha(git.headSha),
      headRef = ref(git.ref),
      baseRef = ref(git.baseRef);
    const tag = marker(request);
    const previous = await findOpening(headRef, baseRef, tag, signal);
    if (previous)
      return previous.head === head
        ? success(previous)
        : failure("head_moved", "The recovered pull request has a different head");
    if ((await client.readBranch(headRef, signal)) !== head)
      return failure("head_moved", "The source branch moved");
    const input = {
      headRef,
      baseRef,
      title:
        typeof request.params.title === "string" ? request.params.title : request.workItem.title,
      body: [escapeMarker(request.params.body), tag].filter(Boolean).join("\n\n"),
    };
    return openingReceipt(await client.openChange(input, signal), input, head, tag);
  });

  const status = register("status", client.statusGuarantee, async (request, signal) => {
    const key = keyFor(request);
    const git = request.change?.git;
    const head = sha(git?.headSha ?? request.params.sha);
    const { state, name, url, description } = request.params;
    if (state !== "pending" && state !== "passed" && state !== "failed")
      return failure("invalid_status", "Invalid Azure DevOps status state");
    if (git && request.params.sha !== undefined && sha(request.params.sha) !== head)
      return failure("head_moved", "The requested status SHA differs from the Git artifact");
    const statusId = await client.publishChangeStatus(
      key,
      {
        sha: head,
        state,
        name: string(name),
        url: string(url),
        runId: request.runId,
        stageId: request.stage.id,
        ...(typeof description === "string" && { description }),
        ...(git && { ref: git.ref }),
      },
      signal,
    );
    return { ok: true, result: { statusId, number: key.number, headSha: head } };
  });

  const comment = register("comment", guarantees.comment, async (request, signal) => {
    const key = keyFor(request),
      tag = marker(request);
    const change = await client.readChangeState(key, signal);
    const previous = (await client.listComments(key, signal)).find((note) =>
      marked(note.body, note.author, tag),
    );
    if (!previous && request.change && change.head !== sha(request.change.git.headSha))
      return failure("head_moved", "The pull request moved before commenting");
    const note =
      previous ??
      (await client.comment(key, `${escapeMarker(string(request.params.body))}\n\n${tag}`, signal));
    if (!marked(note.body, note.author, tag))
      throw Error("Unexpected Azure DevOps comment receipt");
    return {
      ok: true,
      externalUrl: `${change.url}?discussionId=${note.id}`,
      result: { number: key.number, commentId: note.id },
    };
  });

  const merge = register(
    "merge_pull_request",
    guarantees.merge,
    async (request, signal) => {
      const artifact = request.change;
      if (!artifact) return failure("change_required", "Merging requires a Git artifact");
      if (
        !request.approval?.approvalId ||
        !request.approval.bindsTo.some(
          (item) => item.name === artifact.name && item.hash === artifact.hash,
        )
      )
        return failure("approval_required", "Merge approval must bind this Git artifact");

      const key = keyFor(request),
        git = artifact.git;
      const head = sha(git.headSha),
        base = sha(git.baseSha);
      const headRef = ref(git.ref),
        baseRef = ref(git.baseRef);
      const intent: AzureDevOpsMergeIntent = {
        key: digest(
          binding.tenantId,
          binding.teamId,
          binding.projectId,
          binding.sourceId,
          binding.origin,
          binding.repoId,
          request.runId,
          request.idempotencyKey,
        ),
        binding,
        runId: request.runId,
        effectKey: request.idempotencyKey,
        number: key.number,
        approvedHead: head,
        approvedBase: base,
        headRef,
        baseRef,
        artifactHash: artifact.hash,
        approvalId: request.approval.approvalId,
        ...(request.authority && { authority: request.authority }),
      };
      const journal = options.mergeJournal;
      const matchesChange = (change: ForgeChange) =>
        change.number === key.number && matchRefs(change, headRef, baseRef);
      const provesLanding = (change: ForgeChange) =>
        matchesChange(change) && change.state === "merged" && change.landed === head;

      async function readMergeOutcome() {
        try {
          const observed = await client.readChangeState(key, signal);
          if (provesLanding(observed)) return success(observed, head);
        } catch {
          // An unavailable canonical read leaves the reserved write unsettled.
        }
        return unknownMerge();
      }
      async function settlePreflight(result: EffectResult) {
        // Another delivery can reserve while these preflight reads are in flight.
        if (!result.ok && (await journal?.has(intent, signal))) return readMergeOutcome();
        return result;
      }
      function preflight(change: ForgeChange): EffectResult | undefined {
        if (!matchesChange(change))
          return failure("change_mismatch", "The Azure DevOps pull request or refs differ");
        if (change.head !== head) return failure("head_moved", "The approved head does not match");
        if (change.state === "merged") {
          if (!change.landed) return unknownMerge();
          return change.landed === head && change.base === base
            ? success(change)
            : failure(
                "merge_conflict",
                "The recorded merge differs from the approved Git artifact",
              );
        }
        if (change.autoMerge) return unknownMerge();
        if (change.state !== "open" || change.draft)
          return failure("not_mergeable", "The Azure DevOps pull request is closed or draft");
        if (change.base !== base) return failure("base_moved", "The approved target has moved");
      }
      if (await journal?.has(intent, signal)) return readMergeOutcome();
      const initial = await client.readChangeState(key, signal);
      const known = preflight(initial);
      if (known) return settlePreflight(known);
      const permit = await options.authorizeMerge?.(request, initial, signal);
      if (
        !journal ||
        permit?.base !== "provider_fenced" ||
        permit.source !== "durably_fenced_factory_only"
      )
        return settlePreflight(
          failure(
            "merge_policy",
            "Azure DevOps merge requires a durable journal and certified ref fencing",
          ),
        );

      const current = await client.readChange(key, signal);
      const updated = preflight(current);
      if (updated) return settlePreflight(updated);
      if (current.checks !== "passed")
        return settlePreflight(
          failure("checks_required", "The approved head's required checks have not passed"),
        );
      const [source, destination] = await Promise.all([
        client.readBranch(headRef, signal),
        client.readBranch(baseRef, signal),
      ]);
      if (source !== head)
        return settlePreflight(failure("head_moved", "The source branch moved before merge"));
      if (destination !== base)
        return settlePreflight(failure("base_moved", "The destination moved before merge"));

      if (!(await journal.reserve(intent, signal))) return readMergeOutcome();
      try {
        const receipt = await client.merge(current, signal);
        if (provesLanding(receipt)) return success(receipt, head);
      } catch {
        // The same canonical read handles lost replies and queued completions.
      }
      return readMergeOutcome();
    },
    true,
  );

  const revert = register("revert", guarantees.revert, async (request, signal) => {
    const original = await client.readChangeState(keyFor(request), signal);
    const landed = sha(request.params.mergedCommit),
      base = sha(request.params.baseSha);
    if (original.state !== "merged" || original.landed !== landed)
      return failure("revert_mismatch", "Revert requires the confirmed landed commit");
    const tag = marker(request);
    const headRef = `factory/revert/${digest(request.runId, request.idempotencyKey)}`;
    const previous = await findOpening(headRef, original.baseRef, tag, signal);
    if (previous) return success(previous);
    if (!options.prepareRevert)
      return failure("revert_unavailable", "The trusted inverse Git backend is unavailable");
    if ((await client.readBranch(original.baseRef, signal)) !== base)
      return failure("base_moved", "The revert target moved");
    const { headSha } = await options.prepareRevert(
      {
        binding,
        original,
        mergedCommit: landed,
        baseSha: base,
        headRef,
        effectKey: request.idempotencyKey,
      },
      signal,
    );
    if ((await client.readBranch(original.baseRef, signal)) !== base)
      return failure("base_moved", "The revert target moved during preparation");
    if ((await client.readBranch(headRef, signal)) !== sha(headSha))
      return failure("head_moved", "The prepared revert branch moved");
    const input = {
      headRef,
      baseRef: original.baseRef,
      title: `Revert "${original.title}"`,
      body: [`Reverts ${landed}`, escapeMarker(request.params.reason), tag]
        .filter(Boolean)
        .join("\n\n"),
    };
    return openingReceipt(await client.revert(input, signal), input, headSha, tag);
  });

  const effectors = [open, status, comment, merge, revert];
  if (guarantees.markReady) {
    effectors.push(
      register("mark_ready", guarantees.markReady, async (request, signal) => {
        const key = keyFor(request);
        const change = await client.readChangeState(key, signal);
        if (change.state !== "open" || !client.markReady)
          return failure("not_open", "Only an open Azure DevOps pull request can be marked ready");
        if (!change.draft) return success(change);
        const updated = await client.markReady(change, signal);
        if (updated.number !== change.number || updated.draft)
          throw Error("Unexpected ready receipt");
        return success(updated);
      }),
    );
  }
  return effectors;
}

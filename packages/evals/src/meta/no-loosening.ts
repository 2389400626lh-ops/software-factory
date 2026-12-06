import { canonical, requestDigest } from "@agentrail/core";
import type { CacheAwareEvaluator, GateContext } from "@agentrail/gates";
import { digest, record } from "../manifest.ts";

import type { effectiveMetaConfig } from "./effective.ts";
import { isMetaProposal, type Proposal, proposalKind } from "./proposal.ts";

/** Supplied by the trusted verifier using the immutable base/head trees. Resolve every
 * path component, including absent leaves. document is the validated source document
 * (plain text for context). effective is the complete resolved policy/configuration
 * with provenance hashes removed and profile/workflow specs keyed by resource name.
 * boundaries are resolved from the trusted model registry, never from a proposal. */
export interface MetaSnapshot {
  /** Content address of the effective configuration and its pinned resources. */
  pin: string;
  canonicalPath: string;
  mode: "100644" | "absent";
  document: unknown;
  effective: ReturnType<typeof effectiveMetaConfig>;
  boundaries: Readonly<Record<string, { provider: string; residency: string }>>;
}
export type ReadMetaSnapshot = (
  ctx: GateContext,
  revision: "base" | "head",
  path: string,
) => Promise<MetaSnapshot | null>;

type Delta = { path: string[]; before: unknown; after: unknown };
function differences(before: unknown, after: unknown, path: string[] = []): Delta[] {
  if (canonical(before) === canonical(after)) return [];
  if ((record(before) && record(after)) || (Array.isArray(before) && Array.isArray(after))) {
    const left = Object.entries(before);
    const right = new Map(Object.entries(after));
    if (left.length === right.size && left.every(([key]) => right.has(key)))
      return left.flatMap(([key, value]) => differences(value, right.get(key), [...path, key]));
  }
  return [{ path, before, after }];
}

function permitted(proposal: Proposal, base: MetaSnapshot, head: MetaSnapshot) {
  const {
    kind,
    target: path,
    edits: [edit],
  } = proposal;
  if (
    !record(base.effective) ||
    !record(head.effective) ||
    !record(base.effective.policies) ||
    !Object.keys(base.effective.policies).length ||
    canonical(base.boundaries) !== canonical(head.boundaries)
  )
    return false;
  const effective = differences(base.effective, head.effective);
  if (kind === "context")
    return (
      (typeof base.document === "string" || (base.mode === "absent" && base.document === null)) &&
      typeof head.document === "string" &&
      edit.field === "body" &&
      head.document === edit.value &&
      head.document.trim().length > 0 &&
      base.document !== head.document &&
      !effective.length
    );
  const source = differences(base.document, head.document);
  const leaf = source[0];
  const resolved = effective[0];
  if (
    source.length !== 1 ||
    effective.length !== 1 ||
    !leaf ||
    !resolved ||
    leaf.before !== resolved.before ||
    leaf.after !== edit.value ||
    leaf.after !== resolved.after
  )
    return false;
  const name = path.slice(path.lastIndexOf("/") + 1, -5);
  if (kind === "profile")
    return (
      edit.field === "context.budget_tokens" &&
      canonical(leaf.path) === canonical(["spec", "context", "budget_tokens"]) &&
      canonical(resolved.path) === canonical(["profiles", name, "context", "budget_tokens"]) &&
      typeof leaf.before === "number" &&
      typeof leaf.after === "number" &&
      Number.isSafeInteger(leaf.after) &&
      leaf.after > 0 &&
      leaf.before > leaf.after
    );
  if (
    !record(head.document) ||
    !record(head.document.spec) ||
    !Array.isArray(head.document.spec.stages)
  )
    return false;
  const index = leaf.path[2] ?? "";
  const stage: unknown = head.document.spec.stages[Number(index)];
  if (
    canonical(leaf.path) !== canonical(["spec", "stages", index, "model"]) ||
    canonical(resolved.path) !== canonical(["workflows", name, "stages", index, "model"]) ||
    !record(stage) ||
    stage.kind !== "agent" ||
    edit.field !== `stages.${stage.id}.model` ||
    typeof leaf.before !== "string" ||
    typeof leaf.after !== "string"
  )
    return false;
  const old = base.boundaries[leaf.before],
    next = head.boundaries[leaf.after];
  return (
    !!old?.provider &&
    !!old.residency &&
    old.provider === next?.provider &&
    old.residency === next.residency
  );
}

export function createNoLooseningEvaluator(
  read: ReadMetaSnapshot,
  selected: (ctx: GateContext) => Promise<Proposal | null>,
): CacheAwareEvaluator {
  return {
    kinds: ["builtin.no_loosening"],
    tier: "static",
    cache: "never",
    async evaluate(ctx) {
      const fail = {
        result: "fail" as const,
        summary: "Expected one permitted change with complete effective configuration evidence",
      };
      const [file] = ctx.change.files;
      if (ctx.change.files.length !== 1 || !file || file.binary) return fail;
      const kind = proposalKind(file.path);
      if (!kind || (file.previousPath !== undefined && proposalKind(file.previousPath) !== kind))
        return fail;
      // Moving even between eligible paths changes two resource identities.
      if (
        file.previousPath !== undefined ||
        !(file.status === "modified" || (kind === "context" && file.status === "added"))
      )
        return fail;
      try {
        const [base, head, proposal] = await Promise.all([
          read(ctx, "base", file.path),
          read(ctx, "head", file.path),
          selected(ctx),
        ]);
        if (
          !base ||
          !head ||
          !digest(base.pin) ||
          !digest(head.pin) ||
          base.pin === head.pin ||
          base.canonicalPath !== file.path ||
          head.canonicalPath !== file.path ||
          base.mode !== (file.status === "added" ? "absent" : "100644") ||
          head.mode !== "100644" ||
          !isMetaProposal(proposal) ||
          proposal.target !== file.path ||
          proposal.kind !== kind ||
          !permitted(proposal, base, head) ||
          ctx.signal.aborted
        )
          return fail;
        const pins = {
          diff: ctx.change.artifactHash,
          baseline: base.pin,
          candidate: head.pin,
          target: proposal.metric,
        };
        if (!digest(pins.diff)) return fail;
        const evidence = await ctx.evidence.put({
          kind: "report",
          label: "Effective configuration comparison",
          mediaType: "application/json",
          content: canonical(pins),
        });
        if (evidence.hash !== requestDigest(pins)) return fail;
        return { result: "pass", summary: "One permitted factory change", evidence: [evidence] };
      } catch {
        return fail;
      }
    },
  };
}

/** Read Git tree entries without following links. The tree adapter must address the
 * exact immutable revision in ctx.change, including when loading both configs. */
export function createMetaSnapshotReader(source: {
  mode(ctx: GateContext, revision: "base" | "head", path: string): Promise<string | null>;
  load(
    ctx: GateContext,
    revision: "base" | "head",
    path: string,
  ): Promise<Omit<MetaSnapshot, "mode" | "canonicalPath">>;
}): ReadMetaSnapshot {
  return async (ctx, revision, path) => {
    if (!proposalKind(path)) return null;
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const mode = await source.mode(ctx, revision, parts.slice(0, i).join("/"));
      if (mode === null && revision === "base")
        return { ...(await source.load(ctx, revision, path)), mode: "absent", canonicalPath: path };
      if (mode !== "040000") return null;
    }
    const mode = await source.mode(ctx, revision, path);
    if (mode !== "100644" && mode !== null) return null;
    return {
      ...(await source.load(ctx, revision, path)),
      mode: mode ?? "absent",
      canonicalPath: path,
    };
  };
}

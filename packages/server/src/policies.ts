/**
 * Approval policies from pinned run configurations, for `ApprovalView.rules` and the viewer's
 * rights. A run pins its configuration by `run.created.configDigest`; the workflow engine stores
 * that configuration (canonical JSON of packages/workflow's `RunConfig`) in the blob store under
 * the same digest. `approval.requested` names the policy; its spec is `approvals[policy]`.
 */
import { createHash } from "node:crypto";
import type { PolicyBook } from "./projection.ts";
import { isRecord } from "./requests.ts";

type Approvals = Readonly<Record<string, unknown>>;

export type BlobReader = {
  get(hash: string): Promise<{ content: Uint8Array; mediaType?: string } | null>;
};

/** The `approvals` map of a stored configuration, when the bytes are one and match `digest`. */
export function approvalsOfConfig(
  bytes: Uint8Array | string,
  digest: string,
): Approvals | undefined {
  const text = typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes);
  if (`sha256:${createHash("sha256").update(text).digest("hex")}` !== digest) return undefined;
  try {
    const config: unknown = JSON.parse(text);
    return isRecord(config) && isRecord(config.approvals) ? config.approvals : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A policy book over a blob store: `prime` reads a configuration once and keeps its policies
 * (pinned configurations never change). A configuration not found yet is looked up again on the
 * next `prime`. At most `max` configurations are kept, the oldest dropped first.
 */
export function blobPolicies(blobs: BlobReader, max = 64): Required<PolicyBook> {
  const known = new Map<string, Approvals>();
  const loading = new Map<string, Promise<void>>();
  return {
    get: (digest) => known.get(digest),
    prime(digest) {
      if (known.has(digest) || !/^sha256:[a-f0-9]{64}$/.test(digest)) return Promise.resolve();
      let pending = loading.get(digest);
      if (!pending) {
        pending = blobs
          .get(digest)
          .then(
            (blob) => {
              const approvals = blob ? approvalsOfConfig(blob.content, digest) : undefined;
              if (!approvals) return;
              known.set(digest, approvals);
              for (const oldest of known.keys()) {
                if (known.size <= max) break;
                known.delete(oldest);
              }
            },
            () => undefined,
          )
          .finally(() => loading.delete(digest));
        loading.set(digest, pending);
      }
      return pending;
    },
  };
}

/** A fixed policy book: configurations' `approvals` maps by digest (tests and demo data). */
export function staticPolicies(byDigest: Readonly<Record<string, Approvals>>): PolicyBook {
  return { get: (digest) => (Object.hasOwn(byDigest, digest) ? byDigest[digest] : undefined) };
}

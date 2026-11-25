/**
 * The demo agent runs' pinned configuration. A real run pins the compiled workflow (canonical JSON
 * of packages/workflow's `RunConfig`) under `run.created.configDigest`; the demo keeps only the
 * part the server reads, the approval policies, copied from the built-in `dev.issue-to-pr`
 * template. Its digest is the hash of these exact bytes, as the engine's is, so the demo's blobs
 * serve it like any pinned configuration.
 */
import { createHash } from "node:crypto";

export const DEMO_APPROVALS: Readonly<Record<string, unknown>> = {
  plan_review: {
    approvers: { resolver: "requester" },
    count: 1,
    exclude: ["agent"],
    binds_to: "spec",
    decisions: ["approve", "request_changes", "reject"],
    timeout: { remind_every: "1d", expire_after: "7d" },
  },
  review: {
    approvers: { resolver: "codeowners" },
    count: 1,
    exclude: ["requester", "run_initiator", "agent", "last_pusher"],
    binds_to: "change",
    timeout: { remind_every: "1d", escalate_after: "3d", expire_after: "14d" },
  },
  review_high: {
    approvers: { resolver: "codeowners" },
    count: 2,
    exclude: ["requester", "run_initiator", "agent", "last_pusher"],
    binds_to: "change",
    channels: ["web"],
    require: { view_artifact: true, reason: true },
    timeout: { remind_every: "1d", escalate_after: "3d", expire_after: "14d" },
  },
};

const DEMO_CONFIG_TEXT = JSON.stringify({ approvals: DEMO_APPROVALS });
export const DEMO_CONFIG_DIGEST = `sha256:${createHash("sha256").update(DEMO_CONFIG_TEXT).digest("hex")}`;
export const DEMO_CONFIG_BLOB = {
  content: new TextEncoder().encode(DEMO_CONFIG_TEXT),
  mediaType: "application/json",
};

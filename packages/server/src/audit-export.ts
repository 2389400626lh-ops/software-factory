import { createHash, type KeyObject, sign, verify } from "node:crypto";
import {
  type CommitRef,
  canonical,
  emptyLineage,
  extendLineage,
  type LogCommit,
  orderedCommits,
  sameTip,
} from "@agentrail/core";

import { anchorOrgJournal, type OrgEntry, verifyOrgJournal } from "@agentrail/directory";

export type OrgAuditInput = {
  orgWideExport: boolean;
  readRestricted: boolean;
  entries: OrgEntry[];
  key: KeyObject;
};
// Org-wide history has separate authority, signing domain and checkpoint custody.
export function exportOrgAuditBundle(tenantId: string, input: OrgAuditInput) {
  if (
    !input.orgWideExport ||
    !input.readRestricted ||
    input.entries.at(-1)?.org.tenantId !== tenantId
  )
    throw Error("Org-wide export authority required");
  const checkpoint = anchorOrgJournal(input.entries, input.key);
  return {
    checkpoint,
    bundle: [
      ...input.entries.map((entry) => canonical({ kind: "org-entry", entry })),
      canonical({ kind: "org-anchor", ...checkpoint }),
      "",
    ].join("\n"),
  };
}
export function verifyOrgAuditBundle(
  bundle: string,
  key: KeyObject,
  expected: ReturnType<typeof anchorOrgJournal>,
) {
  try {
    const lines = bundle.split("\n");
    if (lines.pop() !== "" || lines.pop() !== canonical({ kind: "org-anchor", ...expected }))
      return false;
    const entries = lines.map((line) => {
      const { entry } = JSON.parse(line);
      if (line !== canonical({ kind: "org-entry", entry })) throw Error("Invalid org entry");
      return entry;
    });
    return verifyOrgJournal(entries, expected, key);
  } catch {
    return false;
  }
}
/** Call inside the tenant/team store transaction. orderedCommits fixes the cut at its first read. */
export async function captureAuditHistory(
  tx: Parameters<typeof orderedCommits>[0],
): Promise<LogCommit[]> {
  const commits: LogCommit[] = [];
  for await (const commit of orderedCommits(tx)) commits.push(commit);
  return commits;
}
export type AuditScope = { tenantId: string; teamId: string };
export type AuditAuthority = { teamWideExport: boolean; readRestricted: boolean };
export type AuditAnchor = AuditScope & {
  version: 1;
  tip: CommitRef;
  count: number;
  bodySha256: string;
  keyId: string;
  issuedAt: string;
};
export type SignedAuditAnchor = { kind: "anchor"; anchor: AuditAnchor; ed25519: string };
const signingBytes = (a: AuditAnchor) => Buffer.from(`agentrail/audit/v1\n${canonical(a)}`);
const digest = (s: string) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
export function auditAllowed(rights: AuditAuthority) {
  return rights.teamWideExport === true && rights.readRestricted === true;
}
function lineage(commits: readonly LogCommit[]) {
  const history = commits.reduce(extendLineage, emptyLineage());
  if (!history.authority || !history.tip) throw Error("Missing writer baseline");
  return history.tip;
}
export function exportAuditBundle(
  scope: AuditScope,
  rights: AuditAuthority,
  commits: readonly LogCommit[],
  signing: { key: KeyObject; keyId: string; issuedAt: string },
  org?: OrgAuditInput,
) {
  if (!auditAllowed(rights)) throw Error("Full-history export authority required");
  if (signing.key.asymmetricKeyType !== "ed25519") throw Error("Expected Ed25519 key");
  const body = commits.map((commit) => `${canonical({ kind: "commit", commit })}\n`).join("");
  const anchor: AuditAnchor = {
    tenantId: scope.tenantId,
    teamId: scope.teamId,
    version: 1,
    tip: lineage(commits),
    count: commits.length,
    bodySha256: digest(body),
    keyId: signing.keyId,
    issuedAt: signing.issuedAt,
  };
  const checkpoint: SignedAuditAnchor = {
    kind: "anchor",
    anchor,
    ed25519: sign(null, signingBytes(anchor), signing.key).toString("base64"),
  };
  return {
    bundle: `${body + canonical(checkpoint)}\n`,
    checkpoint,
    ...(org && { org: exportOrgAuditBundle(scope.tenantId, org) }),
  };
}
export function verifyAuditBundle(
  bundle: string | Uint8Array,
  key: KeyObject,
  expected?: AuditScope & { checkpoint?: SignedAuditAnchor },
): { ok: true; anchor: AuditAnchor } | { ok: false } {
  try {
    const text =
      typeof bundle === "string"
        ? bundle
        : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bundle);
    const lines = text.split("\n");
    if (key.asymmetricKeyType !== "ed25519" || lines.pop() !== "") return { ok: false };
    const last = lines.pop();
    if (!last) return { ok: false };
    const record = JSON.parse(last),
      a: AuditAnchor = record.anchor;
    if (
      record.kind !== "anchor" ||
      canonical({ kind: "anchor", anchor: a, ed25519: record.ed25519 }) !== last ||
      a.version !== 1 ||
      a.count !== lines.length ||
      a.bodySha256 !== digest(`${lines.join("\n")}\n`)
    )
      return { ok: false };
    const sig = Buffer.from(record.ed25519, "base64");
    if (sig.toString("base64") !== record.ed25519 || !verify(null, signingBytes(a), key, sig))
      return { ok: false };
    if (
      expected &&
      (expected.tenantId !== a.tenantId ||
        expected.teamId !== a.teamId ||
        (expected.checkpoint && canonical(expected.checkpoint) !== last))
    )
      return { ok: false };
    const commits = lines.map((line) => {
      const r = JSON.parse(line);
      if (r.kind !== "commit" || canonical({ kind: "commit", commit: r.commit }) !== line)
        throw Error("Invalid commit line");
      return r.commit;
    });
    return sameTip(lineage(commits), a.tip) ? { ok: true, anchor: a } : { ok: false };
  } catch {
    return { ok: false };
  }
}

import type {
  ApprovalView,
  ContextRecordKind,
  ContextRelation,
  ContextScope,
  PublicDirectory,
  RunStatus,
  Sha256,
} from "@agentrail/contracts";
import { canonical, hashBytes } from "@agentrail/workflow";
import { isHash } from "./codec.ts";
import { SYNC_LIMITS } from "./contract.ts";

export const VIEW = "filtered/v1" as const;
export type FCursor = { view: typeof VIEW; stream: string; seq: number; chain: Sha256 };
export type FContext = {
  id: string;
  kind: ContextRecordKind;
  revision: number;
  digest: Sha256;
  scope: ContextScope;
  title: string;
  body: string;
  tags: string[];
  paths: string[];
  relations: ContextRelation[];
  updatedAt: string;
  actor: string;
};
type BlobRef = { sha256: Sha256; sizeBytes: number; mediaType: string };
type ItemKind =
  | "approval"
  | "stale_approval"
  | "question"
  | "override_request"
  | "inconclusive"
  | "blocked"
  | "returned";
export type FRow =
  | {
      kind: "run";
      id: string;
      status: RunStatus;
      createdAt: string;
      updatedAt: string;
      repo?: string;
      stage?: string;
    }
  | {
      kind: "approval";
      id: string;
      runId: string;
      status: ApprovalView["status"];
      required: number;
      received: number;
    }
  | { kind: "inbox"; id: string; runId: string; itemKind: ItemKind; since: string }
  | { kind: "directory"; id: "team"; value: PublicDirectory }
  | {
      kind: "artifact";
      id: string;
      runId: string;
      artifactType: string;
      blob?: BlobRef;
      git?: { repo: string; commit: string };
      expiredAt?: string;
    }
  | { kind: "context"; id: string; record: FContext };
export type FOp = { op: "put"; row: FRow } | { op: "delete"; kind: FRow["kind"]; id: string };
export type FCommit = FCursor & { ops: FOp[] };
export type FStub = { stub: true; ref: FCursor; sizeBytes: number };
export type FPage = { head: FCursor; commits: (FCommit | FStub)[]; more: boolean };
type ObjectValue = Record<string, unknown>;
export function fields(v: unknown, required: string, optional = ""): v is ObjectValue {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const keys = required.split(" ");
  return (
    keys.every((k) => Object.hasOwn(v, k)) &&
    Object.keys(v).every(
      (k) => keys.includes(k) || (optional !== "" && optional.split(" ").includes(k)),
    )
  );
}
const pattern = (r: RegExp) => (s: unknown) => typeof s === "string" && r.test(s);
const one = (s: unknown, values: string) => typeof s === "string" && values.split(" ").includes(s);
export const filteredId = pattern(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const repo = pattern(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
const run = pattern(/^r_[A-Za-z0-9]{1,40}$/);
const user = pattern(/^(?=[a-z0-9._-]*[._])[a-z0-9]+(?:[._-][a-z0-9]+)*$/);
const stamp = (s: unknown) =>
  typeof s === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(s) &&
  Number.isFinite(Date.parse(s));
const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
const list = (a: unknown, test: (v: unknown) => boolean) => Array.isArray(a) && a.every(test);
const strings = (a: unknown) => list(a, (s) => typeof s === "string");
function scope(s: unknown) {
  return (
    (fields(s, "level") && s.level === "team") ||
    (fields(s, "level repository") && s.level === "repository" && repo(s.repository)) ||
    (fields(s, "level repository paths") &&
      s.level === "paths" &&
      repo(s.repository) &&
      strings(s.paths))
  );
}
function context(r: unknown) {
  return (
    fields(r, "id kind revision digest scope title body tags paths relations updatedAt actor") &&
    filteredId(r.id) &&
    one(r.kind, "decision spec convention runbook note run_summary") &&
    count(r.revision) &&
    Number(r.revision) > 0 &&
    isHash(r.digest) &&
    scope(r.scope) &&
    typeof r.title === "string" &&
    typeof r.body === "string" &&
    strings(r.paths) &&
    strings(r.tags) &&
    list(
      r.relations,
      (v) =>
        fields(v, "type target") &&
        one(v.type, "supersedes depends_on blocks derived_from") &&
        filteredId(v.target),
    ) &&
    stamp(r.updatedAt) &&
    (user(r.actor) || r.actor === "system")
  );
}
function directory(v: unknown) {
  return (
    fields(v, "owner users groups", "defaultRole") &&
    user(v.owner) &&
    (v.defaultRole === undefined || v.defaultRole === "viewer") &&
    list(
      v.users,
      (u) =>
        fields(u, "id roles status", "displayName") &&
        user(u.id) &&
        (u.displayName === undefined || typeof u.displayName === "string") &&
        one(u.status, "active deactivated") &&
        list(u.roles, (r) => one(r, "admin maintainer requester approver viewer")),
    ) &&
    list(
      v.groups,
      (g) =>
        fields(g, "id members", "displayName repos") &&
        pattern(/^[a-z0-9][a-z0-9._/-]{0,127}$/)(g.id) &&
        list(g.members, user) &&
        (g.displayName === undefined || typeof g.displayName === "string") &&
        (g.repos === undefined || strings(g.repos)),
    )
  );
}
function blob(b: unknown) {
  return (
    fields(b, "sha256 sizeBytes mediaType") &&
    isHash(b.sha256) &&
    count(b.sizeBytes) &&
    Number(b.sizeBytes) <= SYNC_LIMITS.blobBytes &&
    pattern(/^[a-z0-9][a-z0-9._+-]*\/[a-z0-9][a-z0-9._+-]*$/i)(b.mediaType)
  );
}
const kinds = "run approval inbox directory artifact context";
export function filteredRow(value: unknown): value is FRow {
  if (!value || typeof value !== "object") return false;
  const v = value as ObjectValue;
  if (!filteredId(v.id)) return false;
  switch (v.kind) {
    case "context":
      return fields(v, "id kind record") && context(v.record) && (v.record as FContext).id === v.id;
    case "run":
      return (
        fields(v, "kind id status createdAt updatedAt", "repo stage") &&
        run(v.id) &&
        stamp(v.updatedAt) &&
        stamp(v.createdAt) &&
        (v.repo === undefined || repo(v.repo)) &&
        (v.stage === undefined || filteredId(v.stage)) &&
        one(
          v.status,
          "queued provisioning running verifying awaiting_approval approved applying verifying_live awaiting_input paused stalled blocked rolling_back succeeded no_op rejected failed expired canceled rolled_back",
        )
      );
    case "approval":
      return (
        fields(v, "kind id runId status required received") &&
        run(v.runId) &&
        one(v.status, "open satisfied changes_requested rejected expired invalidated") &&
        count(v.required) &&
        count(v.received)
      );
    case "inbox":
      return (
        fields(v, "kind id runId itemKind since") &&
        run(v.runId) &&
        one(
          v.itemKind,
          "approval stale_approval question override_request inconclusive blocked returned",
        ) &&
        stamp(v.since)
      );
    case "directory":
      return fields(v, "kind id value") && v.id === "team" && directory(v.value);
    case "artifact":
      return (
        fields(v, "kind id runId artifactType", "git expiredAt blob") &&
        run(v.runId) &&
        pattern(/^[a-z][a-z0-9_]*\/[a-z][a-z0-9_]*$/)(v.artifactType) &&
        ["git", "expiredAt", "blob"].filter((k) => Object.hasOwn(v, k)).length === 1 &&
        (blob(v.blob) ||
          stamp(v.expiredAt) ||
          (fields(v.git, "repo commit") &&
            repo(v.git.repo) &&
            pattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)(v.git.commit)))
      );
    default:
      return false;
  }
}
export function cursorOf({ view, stream, seq, chain }: FCursor): FCursor {
  return { view, stream, seq, chain };
}
export function genesis(stream: string): FCursor {
  if (!filteredId(stream)) throw new Error("invalid filtered stream");
  return { view: VIEW, stream, seq: 0, chain: hashBytes("agentrail/filtered/v1|" + stream) };
}
export function nextCommit(prev: FCursor, ops: FOp[]): FCommit {
  const body = { view: VIEW, stream: prev.stream, seq: prev.seq + 1, ops };
  return { ...body, chain: hashBytes(prev.chain + "|" + hashBytes(canonical(body))) };
}
function cursorValues(v: ObjectValue) {
  return v.view === VIEW && filteredId(v.stream) && count(v.seq) && isHash(v.chain);
}
export function filteredCursor(v: unknown): v is FCursor {
  return fields(v, "view stream seq chain") && cursorValues(v);
}
export const rowKey = (row: Pick<FRow, "kind" | "id">) => row.kind + "\0" + row.id;
export function filteredCommit(v: unknown): v is FCommit {
  if (
    !fields(v, "view stream seq chain ops") ||
    !cursorValues(v) ||
    Number(v.seq) < 1 ||
    !Array.isArray(v.ops) ||
    !v.ops.length
  )
    return false;
  let prior = "";
  return v.ops.every((op) => {
    if (
      !(fields(op, "op row") && op.op === "put" && filteredRow(op.row)) &&
      !(fields(op, "op kind id") && op.op === "delete" && one(op.kind, kinds) && filteredId(op.id))
    )
      return false;
    const key = rowKey((op.op === "put" ? op.row : op) as FRow);
    if (key <= prior) return false;
    prior = key;
    return true;
  });
}
export function filteredPage(p: unknown): p is FPage {
  return (
    fields(p, "head commits more") &&
    filteredCursor(p.head) &&
    typeof p.more === "boolean" &&
    Array.isArray(p.commits) &&
    p.commits.length <= SYNC_LIMITS.pageCommits &&
    p.commits.every(
      (c) =>
        filteredCommit(c) ||
        (fields(c, "stub ref sizeBytes") &&
          c.stub === true &&
          filteredCursor(c.ref) &&
          count(c.sizeBytes) &&
          Number(c.sizeBytes) > 0),
    )
  );
}

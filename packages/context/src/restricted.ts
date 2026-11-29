import { createHash } from "node:crypto";
import type {
  ContextRecordContent,
  ContextRecordKind,
  ContextScope,
  EventEnvelope,
  Sha256,
} from "@agentrail/contracts";
import {
  canonical,
  contentProblem,
  normalizeContent,
  RECORD_KINDS,
  revisionDigest,
  validId,
  validRepository,
} from "./records.ts";

export type RestrictedHandle = {
  recordId: string;
  kind: ContextRecordKind;
  revision: number;
  digest: Sha256;
  sensitivity: "restricted";
};
export type RestrictedRevision = RestrictedHandle & {
  scope: Exclude<ContextScope, { level: "paths" }>;
  blob: { sha256: Sha256; sizeBytes: number; mediaType: "application/json" };
};
type Event<T extends string, P> = EventEnvelope<T, P> & { typeVersion: 2 };
export type RestrictedEvent =
  | Event<"context.record_created", RestrictedRevision>
  | Event<"context.record_revised", RestrictedRevision & { previousDigest: Sha256 }>
  | Event<"context.record_retired", RestrictedHandle>;
const hash = (bytes: Uint8Array): Sha256 =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const digest = (s: unknown) => typeof s === "string" && /^sha256:[0-9a-f]{64}$/.test(s);
const obj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const closed = (v: Record<string, unknown>, keys: string[]) =>
  Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
function routing(scope: ContextScope): RestrictedRevision["scope"] {
  return scope.level === "team"
    ? { level: "team" }
    : { level: "repository", repository: scope.repository };
}
export function restrictedEvent(e: EventEnvelope): e is RestrictedEvent {
  const p = e.payload;
  if (
    e.typeVersion !== 2 ||
    !obj(p) ||
    !validId(p.recordId) ||
    e.stream !== "context:record:" + p.recordId ||
    !RECORD_KINDS.some((k) => k === p.kind) ||
    p.sensitivity !== "restricted" ||
    !digest(p.digest) ||
    !Number.isSafeInteger(p.revision)
  )
    return false;
  const keys = ["recordId", "kind", "revision", "digest", "sensitivity"];
  if (e.type === "context.record_retired") return Number(p.revision) > 1 && closed(p, keys);
  if (e.type === "context.record_revised") {
    if (Number(p.revision) < 2 || !digest(p.previousDigest)) return false;
    keys.push("previousDigest");
  } else if (e.type !== "context.record_created" || p.revision !== 1) return false;
  const b = p.blob,
    s = p.scope;
  return (
    closed(p, [...keys, "blob", "scope"]) &&
    obj(b) &&
    closed(b, ["sha256", "sizeBytes", "mediaType"]) &&
    digest(b.sha256) &&
    Number.isSafeInteger(b.sizeBytes) &&
    Number(b.sizeBytes) >= 0 &&
    Number(b.sizeBytes) <= 256 * 1024 * 1024 &&
    b.mediaType === "application/json" &&
    obj(s) &&
    ((s.level === "team" && closed(s, ["level"])) ||
      (s.level === "repository" &&
        validRepository(s.repository) &&
        closed(s, ["level", "repository"])))
  );
}

export function prepareRestricted(
  recordId: string,
  kind: ContextRecordKind,
  revision: number,
  input: ContextRecordContent,
) {
  if (contentProblem(recordId, kind, input)) throw new Error("invalid record");
  const content = normalizeContent(input);
  const bytes = new TextEncoder().encode(canonical(content));
  const handle: RestrictedRevision = {
    recordId,
    kind,
    revision,
    sensitivity: "restricted",
    digest: revisionDigest(recordId, kind, content),
    scope: routing(content.scope),
    blob: { sha256: hash(bytes), sizeBytes: bytes.length, mediaType: "application/json" },
  };
  return { bytes, handle };
}

export interface ContextBlobs {
  put(content: Uint8Array, mediaType: string): Promise<Sha256>;
  get(hash: Sha256): Promise<{ content: Uint8Array; mediaType: string } | null>;
}
export async function hydrateRestricted(h: RestrictedRevision, blobs: Pick<ContextBlobs, "get">) {
  const value = await blobs.get(h.blob.sha256);
  if (
    !value ||
    value.content.byteLength !== h.blob.sizeBytes ||
    hash(value.content) !== h.blob.sha256 ||
    value.mediaType !== h.blob.mediaType
  )
    throw new Error("restricted content unavailable");
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(value.content);
    const content = JSON.parse(text);
    const verified = prepareRestricted(h.recordId, h.kind, h.revision, content);
    if (
      canonical(verified.handle) !== canonical(h) ||
      verified.handle.blob.sha256 !== h.blob.sha256
    )
      throw new Error();
    return content as ContextRecordContent;
  } catch {
    throw new Error("restricted content unavailable");
  }
}

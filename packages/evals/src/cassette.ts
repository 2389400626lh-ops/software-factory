import { requestDigest } from "@agentrail/core";
import { digest, name, record } from "./manifest.ts";

export type Variant = "baseline" | "candidate";
type Json = string | boolean | number | null | Json[] | { [key: string]: Json };
export interface ReplayCall {
  kind: "model" | "tool";
  model: string;
  /** Exact provider payload including messages, or tool name and arguments. */
  payload: Record<string, Json>;
  toolSchema: Json;
}
export interface ReplayRequest {
  variant: Variant;
  caseId: string;
  baseSnapshot: string;
  configDigest: string;
  /** Null on the first call. Later calls commit to all preceding request/response pairs. */
  previous: string | null;
  call: ReplayCall;
}

function isJson(v: unknown, path: Set<object>): boolean {
  if (v === null || typeof v === "boolean" || typeof v === "string") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v !== "object" || path.has(v)) return false;
  path.add(v);
  const valid = Array.isArray(v)
    ? Array.from(v).every((entry) => isJson(entry, path))
    : (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null) &&
      Object.values(v).every((entry) => isJson(entry, path));
  path.delete(v);
  return valid;
}

export function cassetteKey(request: ReplayRequest): string | null {
  if (!isJson(request, new Set()) || !record(request) || !record(request.call)) return null;
  const c = request.call;
  if (
    (request.variant !== "baseline" && request.variant !== "candidate") ||
    !name(request.caseId) ||
    !digest(request.configDigest) ||
    !digest(request.baseSnapshot) ||
    !(request.previous === null || digest(request.previous)) ||
    !(c.kind === "model" || c.kind === "tool") ||
    !name(c.model) ||
    !record(c.payload) ||
    !Object.hasOwn(c, "toolSchema")
  )
    return null;
  return requestDigest(request);
}

/** A cassette is an ordered JSON array of {key, response}. Duplicate keys are ambiguous. */
export function loadCassettes(json: string) {
  let entries: unknown;
  try {
    entries = JSON.parse(json);
  } catch {
    entries = null;
  }
  const invalid = { ok: false as const, error: { code: "invalid-cassette" as const } };
  if (!Array.isArray(entries)) return invalid;
  const recordings = new Map<string, Json>();
  for (const entry of entries) {
    if (
      !record(entry) ||
      !digest(entry.key) ||
      !Object.hasOwn(entry, "response") ||
      !isJson(entry.response, new Set()) ||
      recordings.has(entry.key)
    )
      return invalid;
    recordings.set(entry.key, entry.response as Json);
  }
  return {
    ok: true as const,
    store: {
      lookup(key: string) {
        if (!recordings.has(key)) return { ok: false as const };
        return { ok: true as const, response: structuredClone(recordings.get(key) as Json) };
      },
    },
  };
}

export type CassetteStore = Extract<ReturnType<typeof loadCassettes>, { ok: true }>["store"];

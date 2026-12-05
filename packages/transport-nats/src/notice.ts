import type { PlacementFence } from "@agentrail/residency/contract";

export type NoticeScope = PlacementFence & { readonly teamId: string };
export type NoticeKind = "event_committed" | "dispatch_wakeup";
export interface Notice {
  readonly id: string;
  readonly kind: NoticeKind;
}

export function token(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    !/[^A-Za-z0-9_-]/.test(value)
  );
}

/** Validate decoded JSON at both ends. Only these two scalar fields reach the wire. */
export function parseNotice(value: unknown): Notice | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !Object.hasOwn(value, "id") ||
    !Object.hasOwn(value, "kind") ||
    Object.keys(value).length !== 2
  )
    return;
  const { id, kind } = value as Partial<Notice>;
  if (token(id) && (kind === "event_committed" || kind === "dispatch_wakeup")) return { id, kind };
}

export function noticeSubject(scope: NoticeScope, kind: NoticeKind): string {
  if (
    ![scope.cellId, scope.tenantId, scope.teamId].every(token) ||
    (kind !== "event_committed" && kind !== "dispatch_wakeup")
  )
    throw new Error("Invalid notice subject");
  return ["sf", scope.cellId, scope.tenantId, scope.teamId, "notices", kind].join(".");
}

/** A dedicated per-team stream. No upstream links can be proven local from a stream name. */
export interface NoticeStream {
  readonly discard: "new";
  readonly subjects: readonly string[];
}

// Accept only local stream settings. A new broker capability requires review.
const disabledStreamFeatures = [
  "allow_direct",
  "mirror_direct",
  "allow_rollup_hdrs",
  "no_ack",
] as const;
const allowedStreamFields = new Set([
  ...disabledStreamFeatures,
  "compression",
  "sealed",
  "deny_delete",
  "deny_purge",
  "consumer_limits",
  "name",
  "description",
  "subjects",
  "discard",
  "sources",
  "storage",
  "retention",
  "max_age",
  "max_msgs",
  "max_bytes",
  "max_consumers",
  "max_msgs_per_subject",
  "max_msg_size",
  "num_replicas",
  "duplicate_window",
]);

export function validateNoticeStream(scope: NoticeScope, config: unknown): NoticeStream {
  const subjects = [
    noticeSubject(scope, "event_committed"),
    noticeSubject(scope, "dispatch_wakeup"),
  ];
  if (!config || typeof config !== "object") throw new Error("Missing notice stream");
  const stream = config as Record<string, unknown>;
  for (const field of Object.keys(stream))
    if (!allowedStreamFields.has(field)) throw new Error(`Unsafe notice stream field: ${field}`);
  if (disabledStreamFeatures.some((field) => field in stream && stream[field] !== false))
    throw new Error("Unsafe notice stream feature");
  if (
    "consumer_limits" in stream &&
    (!stream.consumer_limits ||
      typeof stream.consumer_limits !== "object" ||
      Array.isArray(stream.consumer_limits) ||
      Object.keys(stream.consumer_limits).length !== 0)
  )
    throw new Error("Unsupported notice stream consumer limits");
  if (
    ("sources" in stream && !(Array.isArray(stream.sources) && stream.sources.length === 0)) ||
    stream.discard !== "new" ||
    !Array.isArray(stream.subjects) ||
    stream.subjects.length !== 2 ||
    !subjects.every((s) => (stream.subjects as unknown[]).includes(s))
  )
    throw new Error("Unsafe notice stream subjects or discard policy");
  return Object.freeze({ subjects: Object.freeze(subjects), discard: "new" });
}

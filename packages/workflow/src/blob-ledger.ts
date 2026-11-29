import type { ArtifactManifest, EventEnvelope, EventId, Sha256 } from "@agentrail/contracts";
import { runBlobReferences } from "./blob-refs.ts";
import { canonical } from "./canonical.ts";
import {
  type Expiry,
  type PolicySource,
  type RetentionClass,
  retentionExpiry,
  type TombstoneInfo,
  validExpiry,
  validRetention,
} from "./retention.ts";

export type Sensitivity = "normal" | "restricted";
export type ContentReference = {
  refEvent: EventId;
  stream: string;
  sha256: Sha256;
  createdAt: string;
  classes: RetentionClass[];
  sensitivity: Sensitivity;
  artifactId?: string;
  repo?: PolicySource;
};
export type BlobRead =
  | { state: "live" | "missing" | "lapsed" }
  | { state: "tombstoned"; tombstone: TombstoneInfo };
type OrderedTombstone = { info: TombstoneInfo; order: number };
export type BlobLedgerSnapshot = {
  hashes: [Sha256, ContentReference[]][];
  classes: [Sha256, Sensitivity][];
  holds: [Sha256, string[]][];
  expired: [string, OrderedTombstone][];
  legacy: [Sha256, OrderedTombstone][];
  parents: [Sha256, Sha256[]][];
  citations: [EventId, Sha256[]][];
  runHolds: [string, Sha256[]][];
  ordered: ContentReference[];
  team?: PolicySource;
  repositories: [string, PolicySource][];
  order: number;
};

function restoreSets<K, V>(entries: [K, V[]][] = []) {
  return new Map(entries.map(([key, values]) => [key, new Set(values)]));
}

function saveSets<K, V>(entries: Map<K, Set<V>>): [K, V[]][] {
  return [...entries].map(([key, values]) => [key, [...values]]);
}

export function blobLedger(saved?: BlobLedgerSnapshot) {
  const hashes = new Map<Sha256, Map<EventId, ContentReference>>(
    saved?.hashes.map(([hash, refs]) => [hash, new Map(refs.map((ref) => [ref.refEvent, ref]))]),
  );
  const classes = new Map<Sha256, Sensitivity>(saved?.classes);
  const holds = restoreSets<Sha256, string>(saved?.holds);
  const expired = new Map<string, OrderedTombstone>(saved?.expired);
  const legacy = new Map<Sha256, OrderedTombstone>(saved?.legacy);
  const parents = restoreSets<Sha256, Sha256>(saved?.parents);
  const citations = restoreSets<EventId, Sha256>(saved?.citations);
  const runHolds = restoreSets<string, Sha256>(saved?.runHolds);
  const ordered = saved?.ordered.slice() ?? [];
  let checkedThrough: EventId | undefined;
  let team = saved?.team;
  const repositories = new Map<string, PolicySource>(saved?.repositories);
  let order = saved?.order ?? 0;
  const key = (r: Pick<ContentReference, "refEvent" | "sha256">) => r.refEvent + "|" + r.sha256;
  function tombstone(ref: ContentReference) {
    return legacy.get(ref.sha256) ?? expired.get(key(ref));
  }
  function register(refs: readonly ContentReference[], inventory = false) {
    const pending = new Map<Sha256, Sensitivity>();
    for (const r of refs) {
      const known = pending.get(r.sha256) ?? classes.get(r.sha256);
      const old = hashes.get(r.sha256)?.get(r.refEvent);
      if (!inventory && old && canonical(old) !== canonical(r))
        return { ok: false, error: "conflict" } as const;
      if (!inventory && (legacy.has(r.sha256) || (known && known !== r.sensitivity)))
        return { ok: false, error: "conflict" } as const;
      pending.set(r.sha256, known === "restricted" ? "restricted" : r.sensitivity);
    }
    for (const [hash, cls] of pending) classes.set(hash, cls);
    for (const r of refs) {
      const group = hashes.get(r.sha256) ?? new Map();
      if (!group.has(r.refEvent)) ordered.push(r);
      group.set(r.refEvent, r);
      hashes.set(r.sha256, group);
    }
    return { ok: true } as const;
  }
  function expire(info: TombstoneInfo) {
    if ("refEvent" in info) {
      const ref = hashes.get(info.sha256)?.get(info.refEvent);
      if (!ref || ref.artifactId !== info.artifactId)
        throw new Error("invalid retention reference");
      if (!expired.has(key(ref))) expired.set(key(ref), { info, order: ++order });
    } else legacy.set(info.sha256, { info, order: ++order });
  }
  function hold(hash: Sha256, id: string, active: boolean) {
    const set = holds.get(hash) ?? new Set();
    if (active) set.add(id);
    else set.delete(id);
    if (set.size) holds.set(hash, set);
    else holds.delete(hash);
  }
  function reachable(hash: Sha256, predicate: (h: Sha256) => boolean) {
    const seen = new Set<Sha256>(),
      pending = [hash];
    while (pending.length) {
      const current = pending.pop()!;
      if (seen.has(current)) continue;
      seen.add(current);
      if (predicate(current)) return true;
      for (const parent of parents.get(current) ?? []) pending.push(parent);
    }
    return false;
  }
  const executionHeld = (hash: Sha256) => reachable(hash, (h) => holds.has(h));
  function bundle(parent: Sha256, members: readonly Sha256[]) {
    const sensitivity = classes.get(parent);
    if (
      !sensitivity ||
      members.some((h) => legacy.has(h) || (classes.has(h) && classes.get(h) !== sensitivity))
    )
      return { ok: false, error: "conflict" } as const;
    for (const child of members) {
      classes.set(child, sensitivity);
      const set = parents.get(child) ?? new Set();
      set.add(parent);
      parents.set(child, set);
    }
    return { ok: true } as const;
  }
  function operational(run: string, inputs: readonly Sha256[]) {
    const set = runHolds.get(run) ?? new Set();
    for (const hash of inputs) {
      set.add(hash);
      hold(hash, run, true);
    }
    runHolds.set(run, set);
  }
  function releaseRun(run: string) {
    for (const hash of runHolds.get(run) ?? []) hold(hash, run, false);
    runHolds.delete(run);
  }
  function read(
    hash: Sha256,
    options: {
      restricted: boolean;
      standby?: boolean;
      refEvent?: EventId;
      now: number;
      team?: PolicySource;
    },
  ): BlobRead {
    if (classes.get(hash) === "restricted" && !options.restricted) return { state: "missing" };
    if (options.standby && options.restricted && !options.refEvent && executionHeld(hash))
      return { state: "live" };
    let latest: ReturnType<typeof tombstone>;
    let lapsed = false;
    for (const r of hashes.get(hash)?.values() ?? []) {
      if (options.refEvent && r.refEvent !== options.refEvent) continue;
      const t = tombstone(r);
      if (t) {
        if (!latest || latest.order < t.order) latest = t;
      } else if (retentionExpiry(r, options.team ?? team, options.now)) lapsed = true;
      else return { state: "live" };
    }
    if (latest) return { state: "tombstoned", tombstone: latest.info };
    return { state: lapsed ? "lapsed" : "missing" };
  }
  return {
    snapshot: (): BlobLedgerSnapshot => ({
      hashes: [...hashes].map(([hash, group]) => [hash, [...group.values()]]),
      classes: [...classes],
      holds: saveSets(holds),
      expired: [...expired],
      legacy: [...legacy],
      parents: saveSets(parents),
      citations: saveSets(citations),
      runHolds: saveSets(runHolds),
      ordered: ordered.slice(),
      ...(team && { team }),
      repositories: [...repositories],
      order,
    }),
    /** The fenced writer attests that references, nested members and holds
     * were completely inventoried at this cut. Invalidate before rebuilding. */
    inventory(through: EventId | undefined) {
      checkedThrough = through;
    },
    inventoried: () => checkedThrough !== undefined,
    setTeam(policy: PolicySource | undefined) {
      team = policy;
    },
    team: () => team,
    repositories,
    register,
    expire,
    hold,
    read,
    tombstone,
    bundle,
    operational,
    releaseRun,
    cite(event: EventId, hash: Sha256) {
      const found = citations.get(event) ?? new Set();
      found.add(hash);
      citations.set(event, found);
    },
    citations: (event: EventId) => [...(citations.get(event) ?? [])],
    page(offset: number, limit: number) {
      return ordered.slice(offset, offset + limit);
    },
    classification: (hash: Sha256) => classes.get(hash),
    executionHeld,
    reference: (id: EventId, hash: Sha256) => hashes.get(hash)?.get(id),
    collectible: (hash: Sha256) =>
      checkedThrough !== undefined &&
      (legacy.has(hash) || hashes.has(hash) || parents.has(hash)) &&
      !reachable(
        hash,
        (h) => holds.has(h) || [...(hashes.get(h)?.values() ?? [])].some((r) => !tombstone(r)),
      ),
  };
}
export type BlobLedger = ReturnType<typeof blobLedger>;

/** Fold validated envelopes. Inventory mode conservatively resolves mixed legacy classifications.
 * Callers separately register resolved bundle members and execution holds. Approval digests
 * by themselves do not retain bytes. */
export function foldBlobEvent(
  ledger: BlobLedger,
  e: EventEnvelope,
  repo?: PolicySource,
  inventory = false,
) {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  if (
    e.type === "run.created" &&
    e.typeVersion === 1 &&
    validRetention(p.retention) &&
    typeof p.configDigest === "string"
  )
    ledger.repositories.set(e.stream, { retention: p.retention, digest: p.configDigest });
  repo ??= ledger.repositories.get(e.stream);
  if (e.type === "team_policy.set" && e.stream === "team_policy" && e.typeVersion === 1) {
    const payload = e.payload as { digest: Sha256; policy: { spec: { retention?: unknown } } };
    const retention = payload.policy.spec.retention;
    if (retention !== undefined && !validRetention(retention))
      throw new Error("invalid retention policy");
    ledger.setTeam(retention ? { digest: payload.digest, retention } : undefined);
  }
  if (e.type === "stage.submitted" && e.typeVersion === 1 && Array.isArray(p.artifacts)) {
    const bindings = p.artifacts
      .map((a) => a.hash)
      .filter((h): h is Sha256 => typeof h === "string" && /^sha256:[0-9a-f]{64}$/.test(h));
    ledger.operational(e.stream, bindings);
  }
  if (e.typeVersion === 1 && Array.isArray(p.bindsTo)) {
    for (const binding of p.bindsTo) {
      const h = binding?.hash;
      if (typeof h === "string" && /^sha256:[0-9a-f]{64}$/.test(h)) ledger.cite(e.id, h as Sha256);
    }
  }
  if (
    e.type === "run.status_changed" &&
    ["succeeded", "no_op", "rejected", "failed", "expired", "canceled", "rolled_back"].includes(
      String(p.to),
    )
  )
    ledger.releaseRun(e.stream);
  let sensitivity: Sensitivity = "normal";
  let hashes: readonly Sha256[] = runBlobReferences(e);
  const classes: RetentionClass[] = [];
  let artifactId: string | undefined;
  if (e.type === "artifact.tombstoned") {
    if (e.typeVersion === 1) {
      const p = e.payload as { hash: Sha256; reason: "retention" | "manual" | "secret_detected" };
      ledger.expire({ sha256: p.hash, reason: p.reason, tombstonedAt: e.occurredAt });
    } else if (e.typeVersion === 2) {
      const p = e.payload as Expiry;
      if (
        !validExpiry(p) ||
        p.tombstonedAt !== e.occurredAt ||
        ledger.reference(p.refEvent, p.sha256)?.stream !== e.stream ||
        e.actor.kind !== "system" ||
        e.actor.component !== "retention"
      )
        throw new Error("invalid tombstone");
      ledger.expire(p);
    }
  } else if (e.type === "artifact.recorded") {
    let kind: string;
    if (e.typeVersion === 1) {
      const { manifest } = e.payload as { manifest: ArtifactManifest };
      const derived = manifest.derivedFrom.some((h) => ledger.classification(h) === "restricted");
      if (derived && manifest.sensitivity !== "restricted" && !inventory)
        return { ok: false, error: "conflict" } as const;
      sensitivity = derived ? "restricted" : manifest.sensitivity;
      kind = manifest.type;
      hashes = [manifest.hash];
    } else if (e.typeVersion === 2) {
      const p = e.payload as {
        artifactId: string;
        kind: string;
        blob: { sha256: Sha256 };
        manifestBlob: { sha256: Sha256 };
      };
      artifactId = p.artifactId;
      sensitivity = "restricted";
      kind = p.kind;
      hashes = [p.blob.sha256, p.manifestBlob.sha256];
      if (typeof (e.payload as { slot?: unknown }).slot === "number")
        ledger.operational(e.stream, hashes);
    } else return;
    if (kind === "harness/transcript") classes.push("transcripts");
    if (kind === "harness/trace") classes.push("traces");
    if (kind === "factory/preview") classes.push("previews");
    if (sensitivity === "restricted") classes.push("restricted_artifacts");
  } else if (
    e.typeVersion === 2 &&
    (e.type === "context.record_created" || e.type === "context.record_revised")
  ) {
    sensitivity = "restricted";
    hashes = [(e.payload as { blob: { sha256: Sha256 } }).blob.sha256];
    if ((p.scope as { level: string }).level === "team") repo = undefined;
    classes.push("restricted_context");
  }
  if (
    e.type !== "artifact.recorded" &&
    !e.type.startsWith("context.record_") &&
    e.stream.startsWith("run:")
  ) {
    ledger.operational(e.stream, hashes);
    // Config and stored evidence remain byte consumers after the run. A resume
    // or retry input is operational and loses its hold when the run ends.
    if (!["run.created", "gate.result_recorded", "intake.event_received"].includes(e.type))
      return { ok: true } as const;
    return ledger.register(
      hashes.map((sha256) => ({
        refEvent: e.id,
        stream: e.stream,
        createdAt: e.occurredAt,
        sha256,
        sensitivity: ledger.classification(sha256) ?? "restricted",
        classes: [],
      })),
      inventory,
    );
  }
  return ledger.register(
    hashes.map((sha256) => ({
      refEvent: e.id,
      stream: e.stream,
      createdAt: e.occurredAt,
      sha256,
      sensitivity,
      classes,
      ...(repo && { repo }),
      ...(artifactId && { artifactId }),
    })),
    inventory,
  );
}

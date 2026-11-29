import type { ContextRecordView, Directory, EventEnvelope, Sha256 } from "@agentrail/contracts";
import type { Domain, LogCommit } from "@agentrail/core";
import { type EventStore, journal, type StoreTransaction } from "@agentrail/store";
import { canonical, hashBytes } from "@agentrail/workflow";
import { isHash, isNodeId } from "./codec.ts";
import {
  cursorOf,
  type FCommit,
  type FCursor,
  type FOp,
  type FRow,
  fields,
  filteredId,
  filteredRow,
  genesis,
  nextCommit,
  rowKey,
} from "./filtered-contract.ts";
import type { FilteredSnapshot } from "./filtered-routes.ts";

type Variant<K> = Extract<FRow, { kind: K }>;
/** Inputs at a single trusted commit cut. The caller resolves classifications
 * using the journaled bootstrap inventory, including later-discovered aliases. */
export type FilteredInputs = {
  runs: readonly Variant<"run">[];
  approvals: readonly Variant<"approval">[];
  inbox: readonly Variant<"inbox">[];
  directory?: Directory;
  artifacts: readonly (Variant<"artifact"> & {
    sensitivity: "normal" | "restricted";
    sourceHash: Sha256;
  })[];
  context: readonly (ContextRecordView & { sensitivity: "normal" | "restricted" })[];
  publicHash(hash: Sha256): boolean;
};
export const publicArtifactId = (event: string) => "art_" + hashBytes(event).slice(7);
export function publicRows(input: FilteredInputs) {
  const rows = new Map<string, FRow>();
  function add(row: FRow) {
    if (!filteredRow(row)) throw new Error("invalid public projection");
    const k = rowKey(row);
    if (rows.has(k)) throw new Error("duplicate public row");
    rows.set(k, row);
  }
  for (const { id, status, createdAt, updatedAt, repo, stage } of input.runs)
    add({
      kind: "run",
      id,
      status,
      createdAt,
      updatedAt,
      ...(repo && { repo }),
      ...(stage && { stage }),
    });
  for (const { id, runId, status, required, received } of input.approvals)
    add({ kind: "approval", id, runId, status, required, received });
  for (const { id, runId, itemKind, since } of input.inbox)
    add({ kind: "inbox", id, runId, itemKind, since });
  const d = input.directory;
  if (d)
    add({
      kind: "directory",
      id: "team",
      value: {
        owner: d.owner,
        ...(d.defaultRole && { defaultRole: d.defaultRole }),
        users: d.users.map(({ id, displayName, roles, status }) => ({
          id,
          roles: [...roles],
          status,
          ...(displayName && { displayName }),
        })),
        groups: d.groups.map(({ id, displayName, members, repos }) => ({
          id,
          members: [...members],
          ...(displayName && { displayName }),
          ...(repos && { repos: [...repos] }),
        })),
      },
    });
  for (const a of input.artifacts) {
    if (a.sensitivity !== "normal" || !input.publicHash(a.sourceHash)) continue;
    const row: Variant<"artifact"> = {
      kind: "artifact",
      id: a.id,
      runId: a.runId,
      artifactType: a.artifactType,
    };
    if (a.expiredAt) row.expiredAt = a.expiredAt;
    else if (a.git) row.git = { repo: a.git.repo, commit: a.git.commit };
    else if (a.blob && a.blob.sha256 === a.sourceHash)
      row.blob = {
        sha256: a.blob.sha256,
        sizeBytes: a.blob.sizeBytes,
        mediaType: a.blob.mediaType,
      };
    else throw new Error("invalid artifact reference");
    add(row);
  }
  const records = input.context.filter((r) => r.sensitivity === "normal" && r.status === "active");
  const visible = new Set(records.map((r) => r.id));
  const users = new Set(d?.users.map((u) => u.id));
  for (const r of records) {
    const { scope, title, body, tags, relations } = r.content;
    const actor = r.written.by.startsWith("user:") ? r.written.by.slice(5) : "";
    add({
      kind: "context",
      id: r.id,
      record: {
        id: r.id,
        kind: r.kind,
        revision: r.revision,
        digest: r.digest,
        scope: structuredClone(scope),
        title,
        body,
        tags: tags ?? [],
        paths: scope.level === "paths" ? scope.paths : [],
        relations: (relations ?? [])
          .filter((t) => visible.has(t.target))
          .map(({ type, target }) => ({ type, target })),
        updatedAt: r.written.at,
        actor: users.has(actor) ? actor : "system",
      },
    });
  }
  return rows;
}

/** Fold one trusted transaction before calling this function. Persist the new
 * private checkpoint and any returned commit together under the writer fence. */
export function projectFiltered(
  prev: FCursor,
  prior: ReadonlyMap<string, FRow>,
  input: FilteredInputs,
) {
  const rows = publicRows(input);
  const ops: FOp[] = [];
  for (const key of [...new Set([...prior.keys(), ...rows.keys()])].sort()) {
    const before = prior.get(key),
      after = rows.get(key);
    if (
      before?.kind === "run" &&
      after?.kind === "run" &&
      before.status === after.status &&
      before.repo === after.repo &&
      before.stage === after.stage
    )
      after.updatedAt = before.updatedAt;
    if (after && (!before || canonical(before) !== canonical(after)))
      ops.push({ op: "put", row: after });
    if (!after && before) ops.push({ op: "delete", kind: before.kind, id: before.id });
  }
  return { rows, commit: ops.length ? nextCommit(prev, ops) : undefined };
}

/** Rebuild from the authoritative journal's stable stream id and inventory.
 * The trusted fold supplies the final input for each source transaction; receipts
 * and private-only updates cannot advance the filtered cursor. */
export function filteredProjection(stream: string) {
  const commits: FCommit[] = [];
  let rows = new Map<string, FRow>();
  let expired = new Map<Sha256, string>();
  let live = new Set<Sha256>();
  const zero = genesis(stream);
  const snapshot = (): Omit<FilteredSnapshot, "commit"> & {
    commit(seq: number): FCommit | undefined;
  } => {
    const head = cursorOf(commits.at(-1) ?? zero);
    const visible = live,
      gone = expired;
    return {
      head,
      commit: (seq) =>
        seq >= 1 && seq <= head.seq ? structuredClone(commits[seq - 1]) : undefined,
      blob(hash) {
        if (visible.has(hash)) return { status: 200 };
        const at = gone.get(hash);
        return at ? { status: 410, tombstonedAt: at } : { status: 404 };
      },
    };
  };
  return {
    snapshot,
    apply(input: FilteredInputs) {
      const next = projectFiltered(commits.at(-1) ?? zero, rows, input);
      if (!next.commit) return;
      const gone = new Map(expired);
      for (const op of next.commit.ops) {
        if (op.op !== "put" || op.row.kind !== "artifact" || !op.row.expiredAt) continue;
        const old = rows.get(rowKey(op.row));
        if (old?.kind === "artifact" && old.blob) gone.set(old.blob.sha256, op.row.expiredAt);
      }
      rows = structuredClone(next.rows);
      expired = gone;
      live = new Set(
        [...rows.values()].flatMap((r) => (r.kind === "artifact" && r.blob ? [r.blob.sha256] : [])),
      );
      commits.push(structuredClone(next.commit));
      return next.commit;
    },
  };
}

/** Private bootstrap metadata lives in the full journal so promotion can
 * reconstruct the same public view. Inventory batches are bounded to fit in a
 * full commit. Never expose the full cut or this projection to a filtered peer. */
export const FILTERED_BOOTSTRAP_STREAM = "sync:filtered:v1";
type FullCut = { writer: string; seq: number; chain: Sha256 };
type Bootstrap = {
  stream: string;
  cut: FullCut;
  sealed: boolean;
  classes: Record<string, "normal" | "restricted">;
};
type BootstrapCommand =
  | { kind: "begin"; stream: string; cut: FullCut; replaces?: string }
  | { kind: "inventory"; stream: string; classes: Record<string, "normal" | "restricted"> }
  | { kind: "seal"; stream: string };
function bootstrapCommand(input: unknown): input is BootstrapCommand {
  if (!input || typeof input !== "object") return false;
  const b = input as Record<string, unknown>;
  if (!filteredId(b.stream)) return false;
  if (b.kind === "begin")
    return (
      fields(b, "kind stream cut", "replaces") &&
      (b.replaces === undefined || filteredId(b.replaces)) &&
      fields(b.cut, "writer seq chain") &&
      isNodeId(b.cut.writer) &&
      Number.isSafeInteger(b.cut.seq) &&
      Number(b.cut.seq) > 0 &&
      isHash(b.cut.chain)
    );
  if (b.kind === "seal") return fields(b, "kind stream");
  return (
    b.kind === "inventory" &&
    fields(b, "kind stream classes") &&
    !!b.classes &&
    typeof b.classes === "object" &&
    !Array.isArray(b.classes) &&
    Object.keys(b.classes).length <= 1024 &&
    Object.entries(b.classes).every(([k, v]) => isHash(k) && (v === "normal" || v === "restricted"))
  );
}

export function filteredBootstrapDomain(
  lossyRecovery: (old: Bootstrap, cut: FullCut) => boolean,
): Domain<BootstrapCommand, { filteredBootstrap: Bootstrap | null }> {
  const accepts = (e: EventEnvelope) =>
    e.stream === FILTERED_BOOTSTRAP_STREAM &&
    e.type === "sync.filtered_bootstrap" &&
    e.typeVersion === 1 &&
    e.actor.kind === "system" &&
    e.actor.component === "filtered-bootstrap" &&
    bootstrapCommand(e.payload);
  function fold(old: Bootstrap | null, b: BootstrapCommand): Bootstrap {
    if (b.kind === "begin") {
      if (
        (old && (old.stream === b.stream || old.stream !== b.replaces)) ||
        (!old && b.replaces !== undefined)
      )
        throw new Error("filtered bootstrap conflict");
      return { stream: b.stream, cut: b.cut, sealed: false, classes: {} };
    }
    if (!old || old.stream !== b.stream || old.sealed)
      throw new Error("filtered bootstrap conflict");
    if (b.kind === "seal") return { ...old, sealed: true };
    const classes = { ...old.classes };
    for (const [hash, cls] of Object.entries(b.classes))
      classes[hash] = classes[hash] === "restricted" ? "restricted" : cls;
    return { ...old, classes };
  }
  return {
    accepts,
    workerCommand: () => false,
    acceptsPeer: () => false,
    projections: {
      filteredBootstrap: {
        perStream: true,
        initial: null,
        appliesTo: accepts,
        reduce: (s, e) => fold(s, e.payload as BootstrapCommand),
      },
    },
    decide(cmd, state) {
      if (
        cmd.stream !== FILTERED_BOOTSTRAP_STREAM ||
        cmd.actor.kind !== "system" ||
        cmd.actor.component !== "filtered-bootstrap" ||
        !bootstrapCommand(cmd.body)
      )
        throw new Error("invalid filtered bootstrap");
      const old = state.filteredBootstrap,
        b = cmd.body;
      if (old && b.kind === "begin" && !lossyRecovery(old, b.cut))
        throw new Error("filtered stream continuity required");
      fold(old, b);
      return [{ type: "sync.filtered_bootstrap", typeVersion: 1, payload: b }];
    },
  };
}

type FilteredCheckpoint = {
  sourcePosition: number;
  sourceChain: Sha256;
  head: FCursor;
  rows: [string, FRow][];
  expired: [Sha256, string][];
};
const checkpointKey = (stream: string) => "filtered/v1/" + stream;

/** Run in the trusted writer's serializable transaction. The fold only sees
 * authoritative events, never a receipt or queue payload. A no-op still moves
 * the private source checkpoint. A fork or skipped transaction aborts the cut. */
export async function publishFilteredTransaction(
  tx: StoreTransaction,
  bootstrap: Bootstrap,
  position: number,
  fold: (events: readonly EventEnvelope[], bootstrap: Bootstrap) => Promise<FilteredInputs>,
) {
  if (!bootstrap.sealed) throw new Error("filtered inventory incomplete");
  const key = checkpointKey(bootstrap.stream);
  const saved = await tx.get("checkpoint", key);
  const prior: FilteredCheckpoint | undefined = saved ? JSON.parse(saved) : undefined;
  const log = journal(tx),
    body = await log.body(position);
  if (!body) throw new Error("missing authoritative commit");
  const full: Omit<LogCommit, "events"> & { events: EventEnvelope["id"][] } = JSON.parse(body);
  const cut = await log.find(bootstrap.cut.writer, bootstrap.cut.seq);
  if (!cut || cut.chain !== bootstrap.cut.chain) throw new Error("filtered bootstrap cut mismatch");
  if (prior?.sourcePosition === position && prior.sourceChain === full.chain) return prior.head;
  if (
    position !== (prior?.sourcePosition ?? 0) + 1 ||
    (prior && JSON.parse((await log.body(position - 1)) ?? "null")?.chain !== prior.sourceChain)
  )
    throw new Error("filtered source discontinuity");
  const events = await Promise.all(
    full.events.map(async (id) => {
      const event = await tx.event(id);
      if (!event) throw Error("missing authoritative event");
      return event;
    }),
  );
  const input = await fold(events, bootstrap);
  const rows = new Map(prior?.rows),
    expired = new Map(prior?.expired);
  const head = prior?.head ?? genesis(bootstrap.stream);
  const next = projectFiltered(head, rows, {
    ...input,
    publicHash: (h) =>
      (position <= cut.position
        ? bootstrap.classes[h] === "normal"
        : bootstrap.classes[h] !== "restricted") && input.publicHash(h),
  });
  if (next.commit) {
    for (const op of next.commit.ops) {
      if (op.op !== "put" || op.row.kind !== "artifact" || !op.row.expiredAt) continue;
      const old = rows.get(rowKey(op.row));
      if (old?.kind === "artifact" && old.blob) expired.set(old.blob.sha256, op.row.expiredAt);
    }
    await tx.put("checkpoint", key + "/" + next.commit.seq, canonical(next.commit));
  }
  const state: FilteredCheckpoint = {
    sourcePosition: position,
    sourceChain: full.chain,
    head: next.commit ? cursorOf(next.commit) : head,
    rows: [...next.rows],
    expired: [...expired],
  };
  await tx.put("checkpoint", key, JSON.stringify(state));
  return state.head;
}

/** The head, blob grants and tombstones come from one authoritative cut. Commit
 * slices can be fetched lazily: their keys are immutable within that stream. */
export async function publishedFilteredSnapshot(
  store: EventStore,
  stream: string,
): Promise<FilteredSnapshot> {
  const key = checkpointKey(stream);
  const state = await store.transaction(async (tx) => {
    const raw = await tx.get("checkpoint", key);
    const head = await journal(tx).head();
    if (!raw || !head) throw new Error("filtered bootstrap incomplete");
    const state: FilteredCheckpoint = JSON.parse(raw);
    if (head.position !== state.sourcePosition || head.chain !== state.sourceChain)
      throw new Error("filtered projection behind");
    return state;
  });
  const live = new Set(
    state.rows.flatMap(([, r]) => (r.kind === "artifact" && r.blob ? [r.blob.sha256] : [])),
  );
  const expired = new Map(state.expired);
  return {
    head: state.head,
    async commit(seq) {
      if (!Number.isSafeInteger(seq) || seq < 1 || seq > state.head.seq) return;
      const raw = await store.transaction((tx) => tx.get("checkpoint", key + "/" + seq));
      if (!raw) throw new Error("filtered commit unavailable");
      return JSON.parse(raw) as FCommit;
    },
    blob(hash) {
      if (live.has(hash)) return { status: 200 };
      const tombstonedAt = expired.get(hash);
      return tombstonedAt ? { status: 410, tombstonedAt } : { status: 404 };
    },
  };
}

import { canonical } from "@agentrail/workflow";
import { isNodeId, parseJson, readValue, utf8 } from "./codec.ts";
import { type PeerResponse, SYNC_LIMITS, SYNC_PREFIX, SYNC_PROTOCOL } from "./contract.ts";
import {
  cursorOf,
  type FCommit,
  type FCursor,
  type FStub,
  fields,
  filteredCommit,
  filteredCursor,
  filteredPage,
} from "./filtered-contract.ts";
import type { FilteredStore } from "./filtered-store.ts";

/** The transport must authenticate exactly the selected candidate identity; a
 * handoff hint never adds an identity to the configured trust set. */
export interface FilteredPeer {
  node: string;
  request(
    method: string,
    path: string,
    body?: Uint8Array,
    headers?: Record<string, string>,
  ): Promise<PeerResponse>;
}
async function expand(peer: FilteredPeer, stub: FStub) {
  if (stub.sizeBytes > SYNC_LIMITS.blobBytes) throw new Error("filtered commit too large");
  const bytes = new Uint8Array(stub.sizeBytes);
  for (let i = 0; i < bytes.length; i += SYNC_LIMITS.pageBytes) {
    const end = Math.min(bytes.length, i + SYNC_LIMITS.pageBytes) - 1;
    const r = await peer.request(
      "GET",
      `${SYNC_PREFIX}/filtered-commits/${stub.ref.stream}/${stub.ref.seq}`,
      undefined,
      { range: `bytes=${i}-${end}` },
    );
    if (
      r.status !== 206 ||
      r.headers["content-range"] !== `bytes ${i}-${end}/${bytes.length}` ||
      r.body.length !== end - i + 1
    )
      throw new Error("invalid filtered range");
    bytes.set(r.body, i);
  }
  const c = parseJson(bytes)?.value;
  if (
    !filteredCommit(c) ||
    canonical(cursorOf(c)) !== canonical(stub.ref) ||
    !Buffer.from(bytes).equals(Buffer.from(canonical(c)))
  )
    throw new Error("invalid filtered stub");
  return c;
}
/** A new consumer discovers its stream here. Reconnects name the pinned cursor. */
export async function discoverFiltered(
  peer: FilteredPeer,
  candidates: ReadonlySet<string>,
  clock = Date.now,
  start?: FCursor,
) {
  if (!candidates.has(peer.node)) throw new Error("untrusted filtered source");
  const h = await peer.request(
    "POST",
    SYNC_PREFIX + "/hello",
    utf8(
      JSON.stringify({
        roles: ["filtered_replica"],
        protocol: SYNC_PROTOCOL,
        version: "1",
        clock: clock(),
        ...(start && { lastFiltered: start }),
      }),
    ),
  );
  const welcome = parseJson(h.body)?.value;
  if (h.status !== 200 || !fields(welcome, "ok value") || welcome.ok !== true)
    throw new Error("filtered hello refused");
  const w = welcome.value;
  if (
    !fields(w, "node protocol granted state serverTime maxSkewMs filteredHead", "successor") ||
    w.protocol !== SYNC_PROTOCOL ||
    w.node !== peer.node ||
    !Array.isArray(w.granted) ||
    w.granted.length !== 1 ||
    w.granted[0] !== "filtered_replica" ||
    !filteredCursor(w.filteredHead) ||
    !["coordinator", "handing_off", "retired"].includes(String(w.state)) ||
    !Number.isSafeInteger(w.maxSkewMs) ||
    (w.successor !== undefined && !(fields(w.successor, "node") && isNodeId(w.successor.node))) ||
    !Number.isSafeInteger(w.serverTime) ||
    Math.abs(Number(w.serverTime) - clock()) > SYNC_LIMITS.skewMs ||
    (start &&
      (w.filteredHead.stream !== start.stream ||
        w.filteredHead.seq < start.seq ||
        (w.filteredHead.seq === start.seq && w.filteredHead.chain !== start.chain)))
  )
    throw new Error("invalid filtered hello");
  return w.filteredHead;
}
export async function replicateFiltered(
  peer: FilteredPeer,
  candidates: ReadonlySet<string>,
  store: FilteredStore,
  clock = Date.now,
) {
  const bootstrap = await discoverFiltered(peer, candidates, clock, store.cursor());
  for (;;) {
    const after = store.cursor();
    const r = await peer.request(
      "GET",
      `${SYNC_PREFIX}/filtered-log?stream=${after.stream}&after=${after.seq}&chain=${after.chain}`,
    );
    if (r.body.length > SYNC_LIMITS.pageBytes) throw new Error("filtered page too large");
    const p = readValue(r, filteredPage, "filtered page");
    if (!p.ok || p.value.head.seq < bootstrap.seq) throw new Error("invalid filtered page");
    const commits: FCommit[] = [];
    for (const entry of p.value.commits)
      commits.push("stub" in entry ? await expand(peer, entry) : entry);
    if (
      commits.some(
        (c, i) =>
          c.seq !== after.seq + i + 1 || (c.seq === bootstrap.seq && c.chain !== bootstrap.chain),
      )
    )
      throw new Error("filtered discontinuity");
    store.apply(commits, p.value.head, p.value.more);
    if (!p.value.more) return store.cursor();
  }
}

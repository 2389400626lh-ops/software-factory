import { isDeepStrictEqual } from "node:util";
import {
  type Baseline,
  type CommitRef,
  type CoordinatorAuthority,
  chained,
  genesis,
  isReservedWriterId,
  type LogCommit,
  mintWriterId,
  type Successor,
  validCommit,
} from "./commit.ts";

export const commitRef = ({ writer, seq, chain }: CommitRef): CommitRef => ({ writer, seq, chain });
export const sameTip = (a: CommitRef | undefined, b: CommitRef | undefined) =>
  !!a && !!b && a.seq === b.seq && a.writer === b.writer && a.chain === b.chain;

export type Lineage = {
  tip?: CommitRef;
  authority?: CoordinatorAuthority;
  retired?: Successor;
  recovering?: boolean;
  baseline?: Baseline;
  legacy: Baseline;
};
export const emptyLineage = (): Lineage => ({ legacy: { events: 0, receipts: 0, rows: 0 } });

/** Check the transition, baseline counts and global chain before exposing a new prefix. */
export function extendLineage(prefix: Lineage, commit: LogCommit): Lineage {
  if (!validCommit(commit)) throw new Error("invalid commit shape");
  const { chain, ...body } = commit;
  const change = commit.authority;
  const previous = prefix.tip;
  const auth = prefix.authority;
  const next = { ...prefix, tip: commitRef(commit) };
  const promote = change?.kind === "promote";
  if (chained(previous?.chain ?? genesis(commit.writer), body).commit.chain !== chain)
    throw new Error("chain mismatch");
  if (
    commit.seq !== (previous?.writer === commit.writer ? previous.seq + 1 : 1) ||
    (previous && (previous.writer !== commit.writer) !== promote)
  )
    throw new Error("invalid writer sequence");
  if (
    commit.acceptedHead &&
    (!auth ||
      change ||
      !commit.acceptedHead.push.accepted ||
      commit.acceptedHead.push.ref !== commit.acceptedHead.ref ||
      commit.acceptedHead.push.newSha !== commit.acceptedHead.sha)
  )
    throw new Error("invalid head evidence");
  if (
    change &&
    (commit.events.length || commit.queue?.length || commit.receipts?.length || commit.legacy)
  )
    throw new Error("authority commit carries data");
  if (!auth) {
    if (commit.legacy) {
      next.legacy = {
        events: prefix.legacy.events + commit.events.length,
        rows: prefix.legacy.rows + (commit.queue?.length ?? 0),
        receipts: prefix.legacy.receipts + (commit.receipts?.length ?? 0),
      };
    } else {
      if (
        change?.kind !== "start" ||
        change.authority.writer !== commit.writer ||
        !isDeepStrictEqual(change.baseline, prefix.legacy)
      )
        throw new Error("invalid baseline");
      next.authority = change.authority;
      next.baseline = change.baseline;
    }
  } else if (promote) {
    const a = change.authority;
    const burned = a.how === "recovery" ? (a.fencedBy.burnedEpochs ?? []) : [];
    if (
      !sameTip(a.adopted, previous) ||
      a.epoch !== auth.epoch + burned.length + 1 ||
      burned.some((n, i) => n !== auth.epoch + i + 1) ||
      a.writer !== commit.writer ||
      isReservedWriterId(a.coordinator) ||
      a.writer !== mintWriterId(a.epoch, a.key) ||
      a.key === auth.key
    )
      throw new Error("invalid adoption");
    if (
      a.how === "handoff" &&
      (prefix.retired?.node !== a.coordinator || prefix.retired.key !== a.key)
    )
      throw new Error("missing retirement");
    next.authority = a;
    delete next.retired;
    next.recovering = a.how === "recovery";
  } else {
    if (
      commit.legacy ||
      change?.kind === "start" ||
      prefix.retired ||
      commit.writer !== auth.writer
    )
      throw new Error("inactive writer");
    if (change?.kind === "retire") {
      if (
        change.epoch !== auth.epoch ||
        prefix.recovering ||
        isReservedWriterId(change.successor.node) ||
        auth.key === change.successor.key
      )
        throw new Error("invalid retirement");
      next.retired = change.successor;
    }
    if (change?.kind === "resume") {
      if (!prefix.recovering) throw new Error("unexpected resume");
      next.recovering = false;
    }
  }
  return next;
}

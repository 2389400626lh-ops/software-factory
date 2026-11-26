import type { StoreTransaction } from "./types.ts";

/**
 * The commit journal (ADR-0013): one row per committed transaction, in commit order, with an
 * index from a commit's reference (`<writer>:<seq>`) to its position in the log.
 *
 * The store keeps the rows and their order. It doesn't read a body: the engine
 * (`@agentrail/core`) writes each one, computes its chain and checks it on ingest. Everything
 * here goes through the transaction it is given, so a commit is recorded with the writes it
 * describes or not at all.
 *
 * Rows live in the `commit` bucket: `head` (the last entry), `w:<writer>` (that writer's last
 * entry), `r:<writer>:<seq>` (the index) and `p:<position>` (the body).
 */
export type JournalEntry = {
  /** The commit's place in this log, from 1. Local: two logs may place a commit differently. */
  position: number;
  writer: string;
  /** The writer's own counter, gapless from 1. */
  seq: number;
  chain: string;
};

const WRITER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

export function journal(tx: StoreTransaction) {
  async function entry(key: string): Promise<JournalEntry | undefined> {
    const raw = await tx.get("commit", key);
    return raw === undefined ? undefined : JSON.parse(raw);
  }
  const head = () => entry("head");
  const last = (writer: string) => entry(`w:${writer}`);
  return {
    /** The last commit in the log. */
    head,
    /** A writer's last commit. */
    last,
    /** A commit by its reference. */
    find: (writer: string, seq: number) => entry(`r:${writer}:${seq}`),
    /** The body stored at a position. */
    body: (position: number) => tx.get("commit", `p:${position}`),
    /**
     * Appends a commit at the next position. Throws unless `seq` is the writer's next: a gap
     * or a repeat is the caller's bug, never something to store.
     */
    async append(commit: { writer: string; seq: number; chain: string; body: string }) {
      const { writer, seq, chain, body } = commit;
      if (!WRITER.test(writer)) throw new RangeError(`invalid commit writer: ${writer}`);
      const expected = ((await last(writer))?.seq ?? 0) + 1;
      if (seq !== expected)
        throw new RangeError(`commit ${writer}:${seq} is not the writer's next (${expected})`);
      const position = ((await head())?.position ?? 0) + 1;
      const row = JSON.stringify({ position, writer, seq, chain } satisfies JournalEntry);
      await tx.put("commit", `p:${position}`, body);
      await tx.put("commit", `r:${writer}:${seq}`, row);
      await tx.put("commit", `w:${writer}`, row);
      await tx.put("commit", "head", row);
      return position;
    },
  };
}

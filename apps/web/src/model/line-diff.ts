/**
 * A line diff between two versions of a plan (longest common subsequence), for "what changed
 * since the version you commented on". Pure; plans are a few hundred lines at most.
 */

export type DiffOp = {
  kind: "same" | "add" | "remove";
  text: string;
  /** Line number in the old text (same, remove) */
  oldLine?: number;
  /** Line number in the new text (same, add) */
  newLine?: number;
};

const split = (text: string): string[] => {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

export function diffLines(before: string, after: string): DiffOp[] {
  const a = split(before);
  const b = split(after);
  // lcs[i][j]: length of the longest common subsequence of a[i..] and b[j..]
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      (lcs[i] as number[])[j] =
        a[i] === b[j]
          ? ((lcs[i + 1] as number[])[j + 1] as number) + 1
          : Math.max((lcs[i + 1] as number[])[j] as number, (lcs[i] as number[])[j + 1] as number);
  const out: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i] as string, oldLine: i + 1, newLine: j + 1 });
      i++;
      j++;
    } else if (((lcs[i + 1] as number[])[j] as number) >= ((lcs[i] as number[])[j + 1] as number)) {
      out.push({ kind: "remove", text: a[i] as string, oldLine: i + 1 });
      i++;
    } else {
      out.push({ kind: "add", text: b[j] as string, newLine: j + 1 });
      j++;
    }
  }
  for (; i < a.length; i++) out.push({ kind: "remove", text: a[i] as string, oldLine: i + 1 });
  for (; j < b.length; j++) out.push({ kind: "add", text: b[j] as string, newLine: j + 1 });
  return out;
}

export function diffStat(ops: readonly DiffOp[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.kind === "add") added++;
    else if (op.kind === "remove") removed++;
  }
  return { added, removed };
}

/** The lines of the new text that are new or changed, for marking them in the plan. */
export const addedLines = (ops: readonly DiffOp[]): Set<number> =>
  new Set(ops.filter((o) => o.kind === "add").map((o) => o.newLine as number));

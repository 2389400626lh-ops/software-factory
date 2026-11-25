export type Severity = "error" | "warning";

export interface Problem {
  severity: Severity;
  /** A stable, kebab-case identifier for the kind of problem, such as `unknown-gate`. */
  code: string;
  message: string;
  /** Path of the file, relative to the directory that holds `.factory/`, with `/` separators. */
  file: string;
  /** 1-based. `null` for a problem that belongs to a whole file or to the run. */
  line: number | null;
  column: number | null;
  /** JSON pointer into the document, when there is one. */
  pointer?: string;
  /** For `schema` problems: the JSON Schema keyword that failed, such as `enum`. */
  keyword?: string;
  /** For `schema` problems: the keyword's details, such as `{ missingProperty: "policy" }`. */
  params?: Readonly<Record<string, unknown>>;
  /** What to change to fix it, in one sentence (see hints.ts). */
  hint?: string;
}

export function compareProblems(a: Problem, b: Problem): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  const al = a.line ?? 0;
  const bl = b.line ?? 0;
  if (al !== bl) return al - bl;
  const ac = a.column ?? 0;
  const bc = b.column ?? 0;
  if (ac !== bc) return ac - bc;
  if (a.code !== b.code) return a.code < b.code ? -1 : 1;
  if (a.message !== b.message) return a.message < b.message ? -1 : 1;
  return 0;
}

/** Sorts and drops exact duplicates, so output is stable and each problem is reported once. */
export function finalizeProblems(problems: Problem[]): Problem[] {
  const sorted = [...problems].sort(compareProblems);
  return sorted.filter((p, i) => i === 0 || compareProblems(sorted[i - 1] as Problem, p) !== 0);
}

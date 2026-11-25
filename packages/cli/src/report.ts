import type { Problem, Severity } from "./problems.ts";
import { at, type DocEntry } from "./workspace.ts";

/** Collects problems for one document, resolving paths to line and column. */
export class Reporter {
  readonly problems: Problem[];
  constructor(problems: Problem[]) {
    this.problems = problems;
  }

  add(
    entry: DocEntry,
    severity: Severity,
    code: string,
    message: string,
    path: ReadonlyArray<string | number> = [],
    where: "key" | "value" = "value",
    extra: Pick<Problem, "keyword" | "params" | "hint"> = {},
  ): void {
    const pos = at(entry, path, where);
    this.problems.push({
      severity,
      code,
      message,
      file: entry.file,
      line: pos.line,
      column: pos.column,
      pointer:
        `/${path.map((s) => String(s).replaceAll("~", "~0").replaceAll("/", "~1")).join("/")}`.replace(
          /^\/$/,
          "",
        ),
      ...extra,
    });
  }

  error(
    entry: DocEntry,
    code: string,
    message: string,
    path?: ReadonlyArray<string | number>,
    where?: "key" | "value",
  ) {
    this.add(entry, "error", code, message, path, where);
  }

  warn(
    entry: DocEntry,
    code: string,
    message: string,
    path?: ReadonlyArray<string | number>,
    where?: "key" | "value",
  ) {
    this.add(entry, "warning", code, message, path, where);
  }
}

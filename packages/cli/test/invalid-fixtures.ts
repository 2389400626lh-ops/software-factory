/**
 * The invalid fixtures in schemas/v1beta1/fixtures/invalid, and how to tell that `factory
 * validate` rejected one the way its `.expect.json` says. Shared by `invalid-fixtures.test.ts`
 * (the CLI in-process) and `scripts/smoke.ts` (the compiled binary).
 *
 * The expected position is worked out here from the YAML, independently of the CLI's own
 * pointer-to-position code, so a wrong position in the CLI fails the suite.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isMap, isNode, isScalar, LineCounter, parseDocument } from "yaml";

export const INVALID_DIR = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "schemas",
  "v1beta1",
  "fixtures",
  "invalid",
);

export interface ExpectedError {
  pointer: string;
  keyword: string;
  params?: Record<string, unknown>;
}

export interface InvalidFixture {
  name: string;
  /** The file name, which is also how the CLI names it when run from INVALID_DIR. */
  file: string;
  kind: string;
  error: ExpectedError;
}

export function listInvalidFixtures(): InvalidFixture[] {
  return readdirSync(INVALID_DIR)
    .filter((f) => f.endsWith(".expect.json"))
    .sort()
    .map((f) => {
      const name = f.replace(/\.expect\.json$/, "");
      const expect = JSON.parse(readFileSync(join(INVALID_DIR, f), "utf8")) as {
        kind: string;
        error: ExpectedError;
      };
      return { name, file: `${name}.yaml`, kind: expect.kind, error: expect.error };
    });
}

/** The CLI's arguments for one fixture, run with INVALID_DIR as the working directory. */
export const argsFor = (f: InvalidFixture, json: boolean): string[] => [
  "validate",
  f.file,
  "--kind",
  f.kind,
  ...(json ? ["--json"] : []),
];

/** An unknown or misnamed property is reported at its key, one level below the pointer. */
function keyedProperty(e: ExpectedError): string | undefined {
  const p = e.params ?? {};
  const name = p.additionalProperty ?? p.unevaluatedProperty ?? p.propertyName;
  return typeof name === "string" ? name : undefined;
}

const segments = (pointer: string) =>
  pointer === ""
    ? []
    : pointer
        .split("/")
        .slice(1)
        .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));

/** Line and column (1-based) where the expected error must be reported. */
export function expectedPosition(f: InvalidFixture): { line: number; column: number } {
  const lineCounter = new LineCounter();
  const doc = parseDocument(readFileSync(join(INVALID_DIR, f.file), "utf8"), { lineCounter });
  const path = segments(f.error.pointer);
  const key = keyedProperty(f.error);
  let offset: number | undefined;
  const node = path.length === 0 ? doc.contents : doc.getIn(path, true);
  if (key !== undefined && isMap(node)) {
    const pair = node.items.find((it) => isScalar(it.key) && String(it.key.value) === key);
    if (pair && isNode(pair.key) && pair.key.range) offset = pair.key.range[0];
  } else if (isNode(node) && node.range) {
    offset = node.range[0];
  }
  if (offset === undefined)
    throw new Error(`${f.name}: pointer ${f.error.pointer} not in the file`);
  const pos = lineCounter.linePos(offset);
  return { line: pos.line, column: pos.col };
}

interface JsonProblem {
  severity: string;
  code: string;
  pointer?: string;
  keyword?: string;
  params?: Record<string, unknown>;
  line: number | null;
  column: number | null;
}

/** Why the CLI's output fails the fixture's expectation; empty when it meets it. */
export function verify(
  f: InvalidFixture,
  human: { code: number | null; stdout: string },
  json: { code: number | null; stdout: string },
): string[] {
  const failures: string[] = [];
  const { line, column } = expectedPosition(f);
  const where = `${f.file}:${line}:${column}`;
  if (human.code !== 1) failures.push(`exit code ${human.code}, expected 1`);
  if (json.code !== 1) failures.push(`--json exit code ${json.code}, expected 1`);

  const tag = `[schema:${f.error.keyword}]`;
  const lineOk = human.stdout
    .split("\n")
    .some((l) => l.startsWith(`${where}  error  `) && l.endsWith(tag));
  if (!lineOk) failures.push(`no line "${where}  error  … ${tag}" in:\n${human.stdout}`);

  let report: { problems: JsonProblem[] };
  try {
    report = JSON.parse(json.stdout) as { problems: JsonProblem[] };
  } catch {
    return [...failures, `--json output isn't JSON:\n${json.stdout}`];
  }
  const key = keyedProperty(f.error);
  const pointers = new Set([f.error.pointer]);
  if (key !== undefined)
    pointers.add(`${f.error.pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`);
  const match = report.problems.find(
    (p) =>
      p.severity === "error" &&
      p.code === "schema" &&
      p.keyword === f.error.keyword &&
      pointers.has(p.pointer ?? "") &&
      p.line === line &&
      p.column === column &&
      Object.entries(f.error.params ?? {}).every(
        ([k, v]) => JSON.stringify(p.params?.[k]) === JSON.stringify(v),
      ),
  );
  if (!match) {
    failures.push(
      `no JSON problem with keyword ${f.error.keyword} at ${f.error.pointer} (${where}) and params ${JSON.stringify(f.error.params ?? {})}:\n${JSON.stringify(report.problems, null, 1)}`,
    );
  }
  return failures;
}

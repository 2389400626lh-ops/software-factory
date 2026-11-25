import { posix } from "node:path";
import type { ChangeReader } from "@agentrail/gates";

type Framework = "vitest" | "bun" | "jest" | "pytest" | "go";
export type JavascriptFramework = Extract<Framework, "vitest" | "bun" | "jest">;
export type TestGroup = { framework: Framework; cwd: string; paths: string[]; goTests: string[] };

const jsTest = /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const jsTestDir = /(?:^|\/)__tests__\/.+\.[cm]?[jt]sx?$/;
const pythonTest = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/;
const goTest = /_test\.go$/;
const text = new TextDecoder();
const goReport = `
import subprocess, sys

with open(sys.argv[1], "wb") as report:
    with subprocess.Popen(sys.argv[2:], stdout=subprocess.PIPE) as process:
        while chunk := process.stdout.read1(65536):
            report.write(chunk)
            sys.stdout.buffer.write(chunk)
        sys.exit(process.wait())
`;

export function isTest(path: string, configured: boolean) {
  return (
    goTest.test(path) ||
    pythonTest.test(path) ||
    jsTest.test(path) ||
    jsTestDir.test(path) ||
    (configured && /\.(?:[cm]?[jt]sx?|py)$/.test(path))
  );
}

async function project(
  reader: ChangeReader,
  path: string,
): Promise<{ directory: string; framework?: JavascriptFramework }> {
  let directory = posix.dirname(path);
  while (true) {
    const bytes = await reader.readFile("head", posix.join(directory, "package.json"));
    if (bytes) {
      const pkg = JSON.parse(text.decode(bytes));
      const command = typeof pkg.scripts?.test === "string" ? pkg.scripts.test : "";
      const declared = (name: string) =>
        Object.hasOwn(pkg.dependencies ?? {}, name) ||
        Object.hasOwn(pkg.devDependencies ?? {}, name);
      const framework = /\bvitest\b/.test(command)
        ? "vitest"
        : /\bjest\b/.test(command)
          ? "jest"
          : /\bbun\s+test\b/.test(command)
            ? "bun"
            : declared("vitest")
              ? "vitest"
              : declared("jest")
                ? "jest"
                : typeof pkg.packageManager === "string" && pkg.packageManager.startsWith("bun@")
                  ? "bun"
                  : undefined;
      if (framework || directory === ".") return { directory, ...(framework ? { framework } : {}) };
    }
    if (directory === ".") return { directory };
    directory = posix.dirname(directory);
  }
}

export async function testGroup(
  reader: ChangeReader,
  path: string,
  bytes: Uint8Array,
  override?: JavascriptFramework,
): Promise<TestGroup | undefined> {
  if (goTest.test(path)) {
    const goTests = Array.from(
      text
        .decode(bytes)
        .matchAll(/^func[\t ]+((?:Test|Fuzz|Example)(?:[\p{L}\p{N}_]+)?)[\t ]*\(/gmu),
      (match) => match[1] ?? "",
    );
    return {
      framework: "go",
      cwd: posix.dirname(path),
      paths: [path],
      goTests: goTests.filter((name) => name !== "TestMain"),
    };
  }
  if (path.endsWith(".py")) return { framework: "pytest", cwd: ".", paths: [path], goTests: [] };
  const info = await project(reader, path);
  const framework = override ?? info.framework;
  if (framework) return { framework, cwd: info.directory, paths: [path], goTests: [] };
}

export function testCommand(group: TestGroup, report?: string, reporter?: string) {
  const cwd = group.cwd;
  const local = (path: string) => `./${posix.relative(cwd, path)}`;
  const paths = group.paths.map(local);
  const output = report ? local(report) : undefined;
  switch (group.framework) {
    case "vitest":
      return [
        "vitest",
        "run",
        ...(output ? ["--reporter=junit", `--outputFile=${output}`] : []),
        "--",
        ...paths,
      ];
    case "bun":
      return [
        "bun",
        "test",
        ...(output ? ["--reporter=junit", `--reporter-outfile=${output}`] : []),
        ...paths,
      ];
    case "jest":
      return [
        "jest",
        "--runInBand",
        "--runTestsByPath",
        ...(reporter ? ["--reporters=default", `--reporters=${local(reporter)}`] : []),
        "--",
        ...paths,
      ];
    case "pytest":
      return [
        "python3",
        "-m",
        "pytest",
        ...(output ? [`--junitxml=${output}`] : []),
        "--",
        ...paths,
      ];
    case "go": {
      const pattern = `^(${[...new Set(group.goTests)].join("|")})$`;
      if (!output) return ["go", "test", "-count=1", "-run", pattern, "."];
      return [
        "python3",
        "-c",
        goReport,
        output,
        "go",
        "test",
        "-json",
        "-count=1",
        "-run",
        pattern,
        ".",
      ];
    }
  }
}

// Jest ships no JUnit reporter. Keep this in one controlled CJS file so ESM projects can also load it.
export function jestReporter(output: string) {
  return `
const fs = require("node:fs");
const path = require("node:path");
const esc = (value) => String(value).replace(/[<>&"']/g, (ch) => ({
  "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;"
})[ch]);
module.exports = class {
  onRunComplete(_contexts, results) {
    let xml = "<testsuites>";
    for (const file of results.testResults) {
      const relative = esc(path.relative(process.cwd(), file.testFilePath));
      xml += \`<testsuite name="\${relative}" file="\${relative}">\`;
      if (file.testExecError) xml += '<testcase name="suite setup"><error/></testcase>';
      for (const test of file.testResults) {
        const status = test.status === "failed" ? "<failure/>" :
          test.status === "passed" ? "" : "<skipped/>";
        xml += \`<testcase classname="\${esc(test.ancestorTitles.join(" "))}" name="\${esc(test.title)}" time="\${(test.duration ?? 0)/1000}">\${status}</testcase>\`;
      }
      xml += "</testsuite>";
    }
    fs.writeFileSync(${JSON.stringify(output)}, xml + "</testsuites>");
  }
};
`;
}

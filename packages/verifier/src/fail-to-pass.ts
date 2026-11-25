import { createHash, randomUUID } from "node:crypto";
import { matchesGlob, posix } from "node:path";
import type { GateContext, GateEvaluator, GateFinding, GateOutcome } from "@agentrail/gates";
import { type Revision, VerifierError } from "./checkout.ts";
import { shellQuote } from "./command.ts";
import { parseGoReport, parseJUnit, type TestCase } from "./reports.ts";
import {
  isTest,
  type JavascriptFramework,
  jestReporter,
  type TestGroup,
  testCommand,
  testGroup,
} from "./test-commands.ts";
import {
  type ExecutionWorkspace,
  inExecution,
  RUNNER_IMAGE_HINT,
  relativePath,
} from "./workspace.ts";

export type FailToPassOptions = {
  /** Overrides test discovery globs. The v1beta1 gate schema does not declare this field. */
  testGlobs?: readonly string[];
  javascriptFramework?: JavascriptFramework;
};

const text = new TextDecoder();
const encode = new TextEncoder();
const testId = (test: TestCase) => JSON.stringify([test.file, test.className, test.name]);
const displayName = (test: TestCase) => [test.className, test.name].filter(Boolean).join(" / ");
const failure = (test: TestCase) => test.status === "failed" || test.status === "error";

function findingsFor(rev: Revision, tests: TestCase[]): GateFinding[] {
  return tests.map((test) => ({
    severity: "high",
    message: `${rev === "base" ? "Base" : "Head"} test ${test.status}`,
    test: displayName(test),
  }));
}

async function select(ctx: GateContext, options: FailToPassOptions) {
  const groups = new Map<string, TestGroup>();
  const overlays = new Map<string, Uint8Array>();
  for (const file of ctx.change.files) {
    if (file.status === "removed" || file.binary) continue;
    const path = relativePath(file.path);
    if (options.testGlobs && !options.testGlobs.some((glob) => matchesGlob(path, glob))) continue;
    if (!isTest(path, options.testGlobs !== undefined)) continue;
    const bytes = await ctx.reader.readFile("head", path);
    if (!bytes) throw new VerifierError("Could not read a changed test at the head revision");
    const group = await testGroup(ctx.reader, path, bytes, options.javascriptFramework);
    if (!group) return { reason: "Could not determine the JavaScript test framework" } as const;
    overlays.set(path, bytes);
    const key = JSON.stringify([group.framework, group.cwd]);
    const existing = groups.get(key);
    if (existing) {
      existing.paths.push(path);
      existing.goTests.push(...group.goTests);
    } else groups.set(key, group);
  }
  if (!groups.size) return { reason: "No new or changed test files matched" } as const;
  if ([...groups.values()].some((group) => group.framework === "go" && !group.goTests.length)) {
    return { reason: "No named Go tests found in a changed test package" } as const;
  }
  return { groups: [...groups.values()], overlays };
}

async function runTests(
  workspace: ExecutionWorkspace,
  write: NonNullable<ExecutionWorkspace["writeFile"]>,
  ctx: GateContext,
  evidence: NonNullable<GateOutcome["evidence"]>,
  signal: AbortSignal,
  rev: Revision,
  group: TestGroup,
  stage: string,
) {
  signal.throwIfAborted();
  const root = posix.join(group.cwd, `.factory-verifier-${randomUUID()}`);
  const junit = group.framework !== "go";
  const report = posix.join(root, junit ? "junit.xml" : "go.jsonl");
  const reporter = posix.join(root, "jest.cjs");
  // Go redirects stdout, which requires a parent directory before the command starts.
  await write(rev, posix.join(root, "ready"), new Uint8Array());
  if (group.framework === "jest") {
    await write(rev, reporter, encode.encode(jestReporter(posix.relative(group.cwd, report))));
  }
  const launcher = [
    "/bin/sh",
    "-c",
    'export PATH="$PWD/node_modules/.bin:$PATH"; exec "$@"',
    "verifier",
  ];
  const argv = [...launcher, ...testCommand(group, report, reporter)];
  const reproduce = `cd ${shellQuote(group.cwd)} && ${[...launcher, ...testCommand(group)].map(shellQuote).join(" ")}`;
  const result = await workspace.exec(
    rev,
    {
      argv,
      cwd: group.cwd,
      timeoutMs: ctx.gate.timeoutMs,
    },
    signal,
  );
  if (result.reason === "timeout")
    return { outcome: { result: "fail", summary: `${stage} tests timed out`, reproduce } } as const;
  if (result.reason !== "exit" || result.code === 126 || result.code === 127) {
    return {
      outcome: {
        result: "error",
        summary: `${stage} test runner could not execute. ${RUNNER_IMAGE_HINT}.`,
        reproduce,
      },
    } as const;
  }
  const bytes = await workspace.readFile(rev, report);
  if (!bytes)
    return {
      outcome: {
        result: "error",
        summary: `${stage} test runner produced no report. ${RUNNER_IMAGE_HINT}.`,
        reproduce,
      },
    } as const;
  evidence.push(
    await ctx.evidence.put({
      kind: junit ? "junit" : "report",
      label: `${stage} ${group.framework} ${group.cwd} test report`,
      mediaType: junit ? "application/xml" : "application/x-ndjson",
      content: bytes,
    }),
  );
  let tests: TestCase[];
  try {
    tests = (junit ? parseJUnit : parseGoReport)(text.decode(bytes));
  } catch {
    return {
      outcome: { result: "error", summary: `${stage} test report was malformed`, reproduce },
    } as const;
  }
  return { tests, code: result.code, reproduce };
}

function withoutPassed(baseline: TestCase[], head: TestCase[]) {
  const passed = new Set(head.filter((test) => test.status === "passed").map(testId));
  return baseline.filter((test) => !passed.has(testId(test)));
}

export function createFailToPassEvaluator(options: FailToPassOptions = {}): GateEvaluator {
  return {
    kinds: ["builtin.fail_to_pass"],
    tier: "execution",
    evaluate(ctx) {
      return inExecution(ctx, async (workspace, signal, evidence) => {
        const write = workspace.writeFile?.bind(workspace);
        if (!write)
          return {
            result: "error",
            summary: "Fail-to-pass needs a verifier workspace with writeFile",
          };
        const selected = await select(ctx, options);
        if (!selected.groups) return { result: "inconclusive", summary: selected.reason };
        for (const [path, bytes] of selected.overlays) {
          signal.throwIfAborted();
          await write("base", path, bytes);
        }
        const findings: GateFinding[] = [];
        const reproductions: string[] = [];
        let flaky = false;
        let fixed = 0;
        for (const group of selected.groups) {
          const baseline = await runTests(
            workspace,
            write,
            ctx,
            evidence,
            signal,
            "base",
            group,
            "Base",
          );
          if (baseline.outcome) return baseline.outcome;
          if (!baseline.tests.some((test) => test.status !== "skipped")) {
            return {
              result: "inconclusive",
              summary: "Base test run had no executed tests",
              reproduce: baseline.reproduce,
            };
          }
          const failed = baseline.tests.filter((test) => test.status === "failed");
          const errors = baseline.tests.filter((test) => test.status === "error");
          const baselineFindings = findingsFor("base", failed);
          if (
            errors.length ||
            (baseline.code !== 0 && !failed.length) ||
            (baseline.code === 0 && failed.length)
          ) {
            return {
              result: "error",
              summary: "Base test run did not establish a test regression",
              findings: findingsFor("base", [...errors, ...failed]),
              reproduce: baseline.reproduce,
            };
          }
          findings.push(
            ...baselineFindings.map((finding) => ({ ...finding, severity: "info" as const })),
          );
          fixed += failed.length;

          let head = await runTests(workspace, write, ctx, evidence, signal, "head", group, "Head");
          if (head.outcome) return head.outcome;
          const firstFailures = head.tests.filter(failure);
          if (
            head.code !== 0 &&
            firstFailures.length &&
            firstFailures.every((test) => test.status === "failed")
          ) {
            await workspace.reset?.("head");
            head = await runTests(
              workspace,
              write,
              ctx,
              evidence,
              signal,
              "head",
              group,
              "Head rerun",
            );
            if (head.outcome) return head.outcome;
          }
          const remaining = head.tests.filter(failure);
          const missing = withoutPassed([...failed, ...firstFailures], head.tests).filter(
            (test) => !remaining.some((other) => testId(test) === testId(other)),
          );
          if (
            head.code !== 0 ||
            remaining.length ||
            missing.length ||
            !head.tests.some((test) => test.status === "passed")
          ) {
            const failedHead = findingsFor("head", remaining);
            const missingHead: GateFinding[] = missing.map((test) => ({
              severity: "high",
              test: displayName(test),
              message: "Expected a passing head result for this test",
            }));
            const ids = [...new Set([...remaining, ...missing].map(testId))].sort();
            return {
              result: "fail",
              summary: "Changed tests did not pass on head",
              findings: [...findings, ...failedHead, ...missingHead],
              reproduce: head.reproduce,
              fingerprint: createHash("sha256")
                .update(JSON.stringify([ctx.gate.name, ids]))
                .digest("hex"),
            };
          }
          if (firstFailures.length) {
            flaky = true;
            findings.push(
              ...firstFailures.map((test) => ({
                severity: "info" as const,
                test: displayName(test),
                message: "Head test passed on one automatic rerun",
              })),
            );
          }
          reproductions.push(`( ${head.reproduce} )`);
        }
        const reproduce = reproductions.join(" && ");
        if (!fixed)
          return { result: "fail", summary: "Changed tests already pass on base", reproduce };
        return {
          result: "pass",
          summary: `${fixed} baseline test failure${fixed === 1 ? "" : "s"} passed on head`,
          findings,
          reproduce,
          ...(flaky ? { flaky: true } : {}),
        };
      });
    },
  };
}

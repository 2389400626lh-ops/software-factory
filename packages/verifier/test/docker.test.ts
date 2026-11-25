import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  type ChangeFile,
  type ChangeReader,
  createMemoryGateCache,
  runGatePass,
} from "@agentrail/gates";
import { describe, expect, it } from "vitest";
import {
  createCommandEvaluator,
  createFailToPassEvaluator,
  createVerifierProvider,
  secretScanEvaluator,
} from "../src/index.ts";
import { decode, encode, evidenceRecorder, fakeChange, gateContext } from "./harness.ts";

const exec = promisify(execFile);
const docker =
  spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 15_000 }).status === 0;
const image = "sf-p1-15-verifier-fixture:local";
const runSuite = docker || process.env.CI === "true" ? describe : describe.skip;
const failToPass = { kind: "builtin.fail_to_pass", enforcement: "hard_mandatory" } as const;

async function fixture(
  baseFiles: Record<string, string>,
  headFiles: Record<string, string>,
  files: ChangeFile[],
) {
  const dir = await mkdtemp(join(tmpdir(), "sf-p1-15-fixture-"));
  const dispose = () => rm(dir, { force: true, recursive: true });
  const git = (args: string[]) =>
    exec("git", args, {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
  async function commit(contents: Record<string, string>) {
    for (const [path, data] of Object.entries(contents)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), data);
    }
    await git(["add", "."]);
    await git([
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "fixture",
    ]);
    return (await git(["rev-parse", "HEAD"])).stdout.trim();
  }
  try {
    await git(["init", "--template="]);
    const base = await commit(baseFiles);
    const head = await commit(headFiles);
    await writeFile(join(dir, "untracked"), "dirty working copy");
    const change = {
      ...fakeChange,
      repo: { ...fakeChange.repo, url: dir },
      base: { ...fakeChange.base, sha: base },
      head: { ...fakeChange.head, sha: head },
      files,
    };
    const reader: ChangeReader = {
      async patch() {
        return (await git(["diff", base, head])).stdout;
      },
      async readFile(rev, path) {
        try {
          return (
            await exec("git", ["show", `${change[rev].sha}:${path}`], {
              cwd: dir,
              encoding: "buffer",
            })
          ).stdout;
        } catch {
          return null;
        }
      },
    };
    return { change, reader, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

runSuite(
  docker ? "Docker verifier integration" : "Docker verifier integration (Docker unavailable)",
  () => {
    it("runs the exact Node and Python checkouts, keeps logs, and scans only added content", async () => {
      if (!docker)
        throw new Error("CI=true requires a working Docker daemon for verifier integration tests");
      const context = fileURLToPath(new URL(".", import.meta.url));
      await exec("docker", ["build", "-t", image, "-f", join(context, "Dockerfile"), context], {
        timeout: 150_000,
      });
      const { evidence, stored } = evidenceRecorder();
      const signal = new AbortController().signal;
      const provider = createVerifierProvider({
        evidence,
        namePrefix: "sf-p1-15-verifier",
        outputLimitBytes: 8,
        resolveRunner: (runner) => ({
          environment: { image },
          ...(runner === "node"
            ? { setup: ["ln -s /opt/verifier/node_modules node_modules"] }
            : {}),
          verify_commands: {
            probe: "test ! -e untracked && test ! -e .git && printf 'actual artifact output'",
          },
        }),
      });
      const js = await fixture(
        {
          "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "4.1.0" } }),
          "answer.js": "export const answer = 0;\n",
          ".gitattributes": "answer.js export-ignore\n",
        },
        {
          "answer.js": "export const answer = 42;\n",
          "answer.test.js":
            "import { expect, test } from 'vitest';\nimport { answer } from './answer.js';\ntest('answer', () => expect(answer).toBe(42));\n",
        },
        [{ path: "answer.test.js", status: "added", added: 3, removed: 0, binary: false }],
      );
      try {
        const workspace = await provider(js.change, { signal, runner: "node" });
        try {
          const [tests, command] = await Promise.all([
            createFailToPassEvaluator().evaluate(
              gateContext(failToPass, { ...js, evidence, signal, workspace }),
            ),
            createCommandEvaluator().evaluate(
              gateContext(
                {
                  kind: "command",
                  enforcement: "hard_mandatory",
                  run: "{{ runner.verify_commands.probe }}",
                },
                { ...js, evidence, signal, workspace },
              ),
            ),
          ]);
          expect(tests).toMatchObject({
            result: "pass",
            summary: "1 baseline test failure passed on head",
          });
          expect(command.result).toBe("pass");
          await workspace.writeFile?.("head", "probe.txt", encode("written"));
          expect(decode((await workspace.readFile("head", "probe.txt")) ?? "")).toBe("written");
          const capped = await workspace.exec(
            "head",
            { argv: ["printf", "actual artifact output"] },
            signal,
          );
          expect(capped.stdout).toBe("actual a");
          expect(stored.some((entry) => decode(entry.content) === "actual artifact output")).toBe(
            true,
          );
        } finally {
          await workspace.dispose();
        }
      } finally {
        await js.dispose();
      }

      // A deliberately fabricated string exercises gitleaks's token-shaped rule.
      const synthetic = ["ghp", "testtokenQp2kL3fV4sW5xN6yA7zB8cD9eG0h"].join("_");
      const py = await fixture(
        { "answer.py": "answer = 0\n", "legacy.txt": `old = "${synthetic}"\n` },
        {
          "answer.py": "answer = 42\n",
          "test_answer.py":
            "from answer import answer\n\ndef test_answer():\n    assert answer == 42\n",
          "legacy.txt": `old = "${synthetic}"\nnormal line\n`,
          "new.txt": `normal line\nfake = "${synthetic}"\n`,
          ".gitleaksignore": "new.txt:github-pat:2\n",
        },
        [
          { path: "test_answer.py", status: "added", added: 4, removed: 0, binary: false },
          { path: "legacy.txt", status: "modified", added: 1, removed: 0, binary: false },
          { path: "new.txt", status: "added", added: 2, removed: 0, binary: false },
          { path: ".gitleaksignore", status: "added", added: 1, removed: 0, binary: false },
        ],
      );
      try {
        const result = await runGatePass(
          {
            runId: "fixture",
            stage: { id: "verify", attempt: 1 },
            passId: "fixture-pass",
            trigger: "verify_only",
            change: py.change,
            gates: [
              { ...gateContext(failToPass).gate, name: "tests" },
              {
                ...gateContext({ kind: "builtin.secret_scan", enforcement: "hard_mandatory" }).gate,
                name: "secrets",
              },
            ],
          },
          {
            verifier: provider,
            evaluators: [createFailToPassEvaluator(), secretScanEvaluator],
            reader: py.reader,
            evidence,
            cache: createMemoryGateCache(),
            clock: { now: Date.now },
            emit() {},
            signal,
          },
        );
        if (!result.ok) throw new Error(result.error.message);
        const [tests, scan] = result.summary.results;
        expect(tests).toMatchObject({ result: "pass" });
        expect(scan).toMatchObject({
          result: "fail",
          outcome: { findings: [{ path: "new.txt", line: 2 }] },
        });
        expect(JSON.stringify(scan).includes(synthetic)).toBe(false);
        expect(stored.some((entry) => decode(entry.content).includes(synthetic))).toBe(false);
      } finally {
        await py.dispose();
      }
    }, 180_000);
  },
);

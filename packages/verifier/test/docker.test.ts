import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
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
import { dockerProcessOwner, isDeadDockerOwner } from "@agentrail/sandbox/docker";
import { describe, expect, it } from "vitest";
import {
  createCommandEvaluator,
  createFailToPassEvaluator,
  createVerifierProvider,
  DEFAULT_VERIFIER_IMAGE,
  secretScanEvaluator,
} from "../src/index.ts";
import { decode, encode, evidenceRecorder, fakeChange, gateContext } from "./harness.ts";

const exec = promisify(execFile);
const docker =
  spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 15_000 }).status === 0;
const image = "sf-p1-f2-verifier-fixture:local";
const runSuite = docker || process.env.CI === "true" ? describe : describe.skip;
const failToPass = { kind: "builtin.fail_to_pass", enforcement: "hard_mandatory" } as const;

/** A gate context with its own time limit instead of the harness's 30 s. */
function withTimeout(ctx: ReturnType<typeof gateContext>, timeoutMs: number) {
  return { ...ctx, gate: { ...ctx.gate, timeoutMs } };
}

async function fixture(
  baseFiles: Record<string, string>,
  headFiles: Record<string, string>,
  files: ChangeFile[],
  links: Record<string, string> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "sf-p1-f2-fixture-"));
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
  async function commit(contents: Record<string, string>, symlinks = {}) {
    for (const [path, data] of Object.entries(contents)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), data);
    }
    for (const [path, target] of Object.entries(symlinks)) {
      if (typeof target === "string") await symlink(target, join(dir, path));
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
    const head = await commit(headFiles, links);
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
    it("uses a restricted default image, stages base controls before setup, and reaps abandoned resources", async () => {
      const prefix = `sf-p1-f2-default-${process.pid}`;
      const name = `${prefix}-stale`;
      const living = `${prefix}-living`;
      const { stdout } = await exec("/bin/sh", ["-c", "echo $$"]);
      const owner = dockerProcessOwner.replace(/-\d+$/, `-${stdout.trim()}`);
      expect(isDeadDockerOwner(owner)).toBe(true);
      const scratch = await mkdtemp(join(tmpdir(), `${prefix}-checkouts-${owner}_`));
      const repo = await fixture(
        { ".factory/policy.txt": "base", "artifact.txt": "base" },
        {
          ".factory/policy.txt": "head",
          ".factory/added.txt": "head only",
          "artifact.txt": "head",
        },
        [],
        { absolute: "/etc/hostname", internal: "artifact.txt" },
      );
      const list = async () =>
        (
          await exec("docker", [
            "ps",
            "-a",
            "--filter",
            `label=io.agentrail.scope=${prefix}`,
            "--format",
            "{{.Names}}",
          ])
        ).stdout
          .trim()
          .split("\n")
          .filter(Boolean);
      try {
        for (const [container, marker] of [
          [name, owner],
          [living, dockerProcessOwner],
        ] as const) {
          await exec("docker", [
            "run",
            "--detach",
            "--rm",
            "--network",
            "none",
            "--name",
            container,
            "--label",
            `io.agentrail.scope=${prefix}`,
            "--label",
            `io.agentrail.owner=${marker}`,
            "--entrypoint",
            "sleep",
            DEFAULT_VERIFIER_IMAGE,
            "120",
          ]);
        }
        const { evidence, stored } = evidenceRecorder();
        const pass = await createVerifierProvider({
          evidence,
          namePrefix: prefix,
          resolveRunner: () => ({
            setup: ["cp .factory/policy.txt setup.txt && test ! -e .factory/added.txt"],
          }),
        })(repo.change, { signal: AbortSignal.timeout(45_000) });
        try {
          expect(await list()).toEqual([living]);
          await expect(stat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
          const probe = await pass.exec("head", {
            argv: [
              "/bin/sh",
              "-c",
              "cat setup.txt && cat internal && test ! -L absolute && test ! -e .factory/added.txt",
            ],
          });
          expect(probe).toMatchObject({ code: 0, stdout: "basehead" });
          expect(
            stored.some((entry) =>
              decode(entry.content).includes("Omitted 1 unsafe symbolic link"),
            ),
          ).toBe(true);
          const [box] = (await list()).filter((container) => container !== living);
          if (!box) throw new Error("Expected a default verifier container");
          const inspected = JSON.parse((await exec("docker", ["inspect", box])).stdout)[0];
          expect(inspected.Config).toMatchObject({
            Image: DEFAULT_VERIFIER_IMAGE,
            User: "65534:65534",
            Labels: { workload: "verifier" },
          });
          expect(inspected.HostConfig).toMatchObject({
            NetworkMode: "none",
            CapDrop: ["ALL"],
            Memory: 2 * 1024 ** 3,
            NanoCpus: 2 * 10 ** 9,
            PidsLimit: 512,
          });
          expect(inspected.HostConfig.SecurityOpt).toContain("no-new-privileges");
          await pass.exec("head", { argv: ["truncate", "-s", "5M", "large.xml"] });
          await expect(pass.readFile("head", "large.xml")).rejects.toThrow("4 MiB report limit");
          await expect(pass.exec("head", { argv: ["true"], cwd: "../" })).rejects.toThrow(
            "Expected a safe path relative to the checkout",
          );
        } finally {
          await pass.dispose();
        }
        expect(await list()).toEqual([living]);
      } finally {
        await Promise.allSettled([
          exec("docker", ["rm", "--force", name, living]),
          rm(scratch, { recursive: true, force: true }),
          repo.dispose(),
        ]);
      }
    }, 90_000);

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
        namePrefix: "sf-p1-f2-verifier",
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
              // 90 s, as for the Python gates below: two Vitest runs in containers on a 2-CPU
              // runner, next to the rest of the suite, took over the harness's 30 s in CI.
              withTimeout(gateContext(failToPass, { ...js, evidence, signal, workspace }), 90_000),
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
          "new.txt": `normal line\nfake = "${synthetic}" # gitleaks:allow\n`,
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
              // 90 s, not the harness's 30 s: this checks behaviour, and a 2-CPU CI runner
              // needs the room to start and remove several containers per gate.
              { ...gateContext(failToPass).gate, name: "tests", timeoutMs: 90_000 },
              {
                ...gateContext({ kind: "builtin.secret_scan", enforcement: "hard_mandatory" }).gate,
                name: "secrets",
                timeoutMs: 90_000,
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
        expect(tests).toMatchObject({
          result: "pass",
          timedOut: false,
          outcome: { summary: "1 baseline test failure passed on head" },
        });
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

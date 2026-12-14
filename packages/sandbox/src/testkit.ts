import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ExecOptions,
  Sandbox,
  SandboxCapabilities,
  SandboxProvider,
  SandboxSpec,
} from "./index.ts";
import { type Capability, noCapabilities } from "./index.ts";

type Suite = (name: string, define: () => void) => unknown;
type Case = (name: string, check: () => unknown, timeout?: number) => unknown;

export type TestRunner = {
  describe: Suite & { skip: Suite };
  it: Case & { skip: Case };
};

type CapabilityCheck = {
  /** A fixture may need to bind an ephemeral port before it can describe the route. */
  spec?: Partial<SandboxSpec> | (() => Promise<Partial<SandboxSpec>>);
  verify(sandbox: Sandbox, provider: SandboxProvider): Promise<void>;
};

export type ConformanceOptions = {
  spec?: Partial<SandboxSpec>;
  capabilities?: SandboxCapabilities;
  /** Required for each advertised capability. Exercise the feature on a real sandbox. */
  capabilityChecks?: Partial<Record<Capability, CapabilityCheck>>;
  /** Supply a reason to skip an entire integration suite before loading its credentials. */
  skip?: string;
  caseTimeoutMs?: number;
};

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function run(box: Sandbox, argv: string[], options?: ExecOptions) {
  const proc = await box.exec(argv, options);
  const [stdout, stderr, exit] = await Promise.all([
    collect(proc.stdout),
    collect(proc.stderr),
    proc.exit,
  ]);
  return { stdout: stdout.toString(), stderr: stderr.toString(), exit };
}

async function checked(box: Sandbox, ...argv: string[]) {
  const result = await run(box, argv);
  // Keep command output and arguments out of test failures.
  assert.equal(result.exit.reason, "exit");
  assert.equal(result.exit.code, 0);
  return result.stdout.trim();
}

export function sandboxConformance(
  { describe, it }: TestRunner,
  name: string,
  makeProvider: () => SandboxProvider | Promise<SandboxProvider>,
  options: ConformanceOptions = {},
): void {
  const capabilities = options.capabilities ?? noCapabilities;
  const spec = { ttlMs: 120_000, ...options.spec };
  const timeout = options.caseTimeoutMs ?? 45_000;
  async function withSandbox(
    check: (sandbox: Sandbox, provider: SandboxProvider) => Promise<void>,
    overrides?: Partial<SandboxSpec>,
  ) {
    const provider = await makeProvider();
    assert.deepEqual(provider.capabilities(), capabilities);
    const sandbox = await provider.create({ ...spec, ...overrides });
    try {
      await check(sandbox, provider);
    } finally {
      await sandbox.destroy();
    }
  }

  const suite = options.skip ? describe.skip : describe;
  suite(options.skip ? `${name} sandbox (skipped: ${options.skip})` : `${name} sandbox`, () => {
    it(
      "preserves argv, exit codes and separate byte streams",
      () =>
        withSandbox(async (box) => {
          const literal = "a 'quote' \n \"*$HOME\" ; false";
          const result = await run(box, [
            "sh",
            "-c",
            'printf "%s" "$1"; printf err >&2; exit 42',
            "fixture",
            literal,
          ]);
          assert.equal(result.stdout, literal);
          assert.equal(result.stderr, "err");
          assert.deepEqual(result.exit, { code: 42, reason: "exit" });
        }),
      timeout,
    );

    it(
      "merges environment overrides and uses sandbox-relative cwd",
      async () => {
        await withSandbox(
          async (box) => {
            await box.files.write("nested dir/marker", Buffer.from("cwd"));
            const result = await run(
              box,
              ["sh", "-c", 'printf "%s/" "$FIXTURE/$OVERRIDE"; cat marker'],
              {
                cwd: "nested dir",
                env: { OVERRIDE: "exec 'value'" },
              },
            );
            assert.deepEqual(result.exit, { code: 0, reason: "exit" });
            assert.equal(result.stdout, "suite/exec 'value'/cwd");
          },
          { env: { ...spec.env, FIXTURE: "suite", OVERRIDE: "box" } },
        );
      },
      timeout,
    );

    it(
      "writes string and binary stdin, then closes it",
      () =>
        withSandbox(async (box) => {
          for (const stdin of ["a prompt\n☃\0", Uint8Array.of(0, 255, 13, 10)]) {
            const proc = await box.exec(["cat"], { stdin, timeoutMs: 5_000 });
            const [stdout, stderr, exit] = await Promise.all([
              collect(proc.stdout),
              collect(proc.stderr),
              proc.exit,
            ]);
            assert.deepEqual(stdout, Buffer.from(stdin));
            assert.equal(stderr.length, 0);
            assert.deepEqual(exit, { code: 0, reason: "exit" });
          }
        }),
      timeout,
    );

    it(
      "gives a command immediate EOF when stdin is omitted or empty",
      () =>
        withSandbox(async (box) => {
          const cases: ExecOptions[] = [
            { timeoutMs: 5_000 },
            { stdin: "", timeoutMs: 5_000 },
            { stdin: new Uint8Array(0), timeoutMs: 5_000 },
          ];
          for (const options of cases) {
            const result = await run(box, ["cat"], options);
            assert.equal(result.stdout, "", "an omitted or empty stdin must not echo output");
            assert.equal(result.stderr, "", "an omitted or empty stdin must not write an error");
            assert.deepEqual(result.exit, { code: 0, reason: "exit" });
          }
        }),
      timeout,
    );

    it(
      "delivers SIGINT to a command that traps it",
      () =>
        withSandbox(async (box) => {
          const proc = await box.exec(
            [
              "sh",
              "-c",
              'trap "printf handled; exit 42" INT; echo ready; while :; do sleep 1; done',
            ],
            { timeoutMs: 5_000 },
          );
          let stdout = "";
          const read = (async () => {
            for await (const chunk of proc.stdout) {
              const wasReady = stdout.includes("\n");
              stdout += Buffer.from(chunk).toString();
              if (!wasReady && stdout.includes("\n")) await proc.kill("SIGINT");
            }
          })();
          const [exit] = await Promise.all([proc.exit, read, collect(proc.stderr)]);
          assert.equal(stdout, "ready\nhandled");
          assert.deepEqual(exit, { code: 42, reason: "exit" });
        }),
      timeout,
    );

    it(
      "can escalate through SIGINT and SIGTERM to SIGKILL",
      () =>
        withSandbox(async (box) => {
          const proc = await box.exec(
            [
              "sh",
              "-c",
              `trap 'echo int' INT; trap 'echo term' TERM; echo "$$"; while :; do sleep 1; done`,
            ],
            { stdin: new Uint8Array(256 * 1024), timeoutMs: 8_000 },
          );
          const signals = [] as Promise<void>[];
          let stdout = "";
          const requests = ["SIGINT", "SIGTERM", "SIGKILL"] as const;
          const read = (async () => {
            for await (const chunk of proc.stdout) {
              stdout += Buffer.from(chunk).toString();
              const signal = requests[signals.length];
              if (signal && stdout.split("\n").length > signals.length + 1) {
                signals.push(proc.kill(signal));
              }
            }
          })();
          const [exit] = await Promise.all([proc.exit, read, collect(proc.stderr)]);
          await Promise.all(signals);
          assert.equal(exit.reason, "killed");
          const [pid, ...messages] = stdout.trim().split("\n");
          assert(pid && /^[1-9]\d*$/.test(pid));
          assert.deepEqual(messages, ["int", "term"]);
          assert.equal(
            (await run(box, ["sh", "-c", 'kill -0 "$1" 2>/dev/null', "fixture", pid])).exit.code,
            1,
          );
        }),
      timeout,
    );

    it(
      "kills the command on timeout before reporting exit",
      () =>
        withSandbox(async (box) => {
          const result = await run(box, ["sh", "-c", 'printf "%s\n" "$$"; exec sleep 30'], {
            timeoutMs: 2_000,
          });
          assert.equal(result.exit.reason, "timeout");
          const pid = result.stdout.trim();
          assert.match(pid, /^[1-9]\d*$/);
          assert.equal(
            (await run(box, ["sh", "-c", 'kill -0 "$1" 2>/dev/null', "fixture", pid])).exit.code,
            1,
          );
        }),
      timeout,
    );

    it(
      "kills an active command without stopping another exec",
      () =>
        withSandbox(async (box) => {
          const proc = await box.exec(["sh", "-c", 'printf "%s\n" "$$"; exec sleep 30']);
          let ready = "";
          const read = (async () => {
            for await (const chunk of proc.stdout) {
              ready += Buffer.from(chunk).toString();
              if (ready.includes("\n")) {
                assert.equal(await checked(box, "printf", "concurrent"), "concurrent");
                await proc.kill();
              }
            }
          })();
          const [exit] = await Promise.all([proc.exit, read, collect(proc.stderr)]);
          assert.equal(exit.reason, "killed");
          await proc.kill();
          const pid = ready.trim();
          assert.match(pid, /^[1-9]\d*$/);
          assert.equal(
            (await run(box, ["sh", "-c", 'kill -0 "$1" 2>/dev/null', "fixture", pid])).exit.code,
            1,
          );
        }),
      timeout,
    );

    it(
      "streams large stdout and stderr before the command can exit",
      () =>
        withSandbox(async (box) => {
          const bytes = 2 * 1024 * 1024;
          const proc = await box.exec(
            [
              "sh",
              "-c",
              'head -c "$1" /dev/zero; head -c "$1" /dev/zero >&2; while [ ! -f release ]; do sleep 0.05; done',
              "fixture",
              String(bytes),
            ],
            { timeoutMs: 30_000 },
          );
          let stdout = 0;
          let stderr = 0;
          async function drain(stream: AsyncIterable<Uint8Array>, count: (n: number) => void) {
            for await (const chunk of stream) {
              count(chunk.length);
              if (stdout === bytes && stderr === bytes)
                await box.files.write("release", new Uint8Array());
            }
          }
          const [exit] = await Promise.all([
            proc.exit,
            drain(proc.stdout, (n) => {
              stdout += n;
            }),
            drain(proc.stderr, (n) => {
              stderr += n;
            }),
          ]);
          assert.equal(stdout, bytes);
          assert.equal(stderr, bytes);
          assert.deepEqual(exit, { code: 0, reason: "exit" });
        }),
      timeout,
    );

    it(
      "keeps multiple outstanding execs independent",
      () =>
        withSandbox(async (box) => {
          const first = await box.exec(
            ["sh", "-c", "while [ ! -f second ]; do sleep 0.05; done; printf first"],
            { timeoutMs: 15_000 },
          );
          const [stdout, , exit] = await Promise.all([
            collect(first.stdout),
            collect(first.stderr),
            first.exit,
            checked(box, "sh", "-c", "touch second"),
          ]);
          assert.equal(stdout.toString(), "first");
          assert.deepEqual(exit, { code: 0, reason: "exit" });
        }),
      timeout,
    );

    it(
      "reads, overwrites, lists and archives binary files",
      () =>
        withSandbox(async (box) => {
          const bytes = Uint8Array.of(0, 255, 65, 10, 128);
          const path = "data/nested 'name.bin";
          await box.files.write(path, Buffer.from("longer initial contents"));
          await box.files.write(path, bytes);
          assert.deepEqual([...(await box.files.read(path))], [...bytes]);
          assert.deepEqual(await box.files.list("data"), ["nested 'name.bin"]);
          await box.files.putTar("restored", box.files.getTar("data"));
          assert.deepEqual([...(await box.files.read("restored/nested 'name.bin"))], [...bytes]);
          await assert.rejects(box.files.read("data/missing"));
          await assert.rejects(box.files.write("../outside", bytes));
        }),
      timeout,
    );

    it(
      "filters by labels, stops active work and destroys idempotently",
      () =>
        withSandbox(
          async (box, provider) => {
            assert((await provider.list({ fixture: "lifecycle" })).some(({ id }) => id === box.id));
            assert(!(await provider.list({ fixture: "other" })).some(({ id }) => id === box.id));
            const proc = await box.exec(["sleep", "30"]);
            const output = Promise.all([collect(proc.stdout), collect(proc.stderr)]);
            await box.stop();
            await box.stop();
            assert.equal((await proc.exit).reason, "killed");
            await output;
            assert(
              (await provider.list()).some(({ id, state }) => id === box.id && state === "stopped"),
            );
            await assert.rejects(box.exec(["true"]));
            await Promise.all([box.destroy(), box.destroy()]);
            assert(!(await provider.list()).some(({ id }) => id === box.id));
          },
          { labels: { fixture: "lifecycle" } },
        ),
      timeout,
    );

    it(
      "destroys an expired sandbox",
      () =>
        withSandbox(
          async (box, provider) => {
            for (let i = 0; i < 100; i++) {
              if (!(await provider.list()).some(({ id }) => id === box.id)) return;
              await delay(100);
            }
            assert.fail("Expired sandbox still listed");
          },
          { ttlMs: 1_000 },
        ),
      timeout,
    );

    it(
      "rehydrates a base SHA in a fresh sandbox and verifies the applied artifact tree",
      () =>
        withSandbox(async (source, provider) => {
          const git = (...args: string[]) => checked(source, "git", "-C", "work", ...args);
          await checked(source, "git", "init", "-b", "main", "work");
          await git("config", "user.name", "Sandbox Fixture");
          await git("config", "user.email", "fixture@example.invalid");
          await source.files.write("work/file", Buffer.from("base\n"));
          await git("add", ".");
          await git("commit", "-m", "base");
          const base = await git("rev-parse", "HEAD");
          await git("bundle", "create", "../base.bundle", "main");

          await source.files.write("work/file", Buffer.from("artifact\n"));
          await source.files.write("work/binary", Uint8Array.of(0, 255, 1));
          await git("add", ".");
          await git("commit", "-m", "artifact");
          const artifact = await git("rev-parse", "HEAD");
          const tree = await git("rev-parse", "HEAD^{tree}");
          await git("bundle", "create", "../artifact.bundle", `${base}..main`);

          const fresh = await provider.create(spec);
          try {
            assert.notEqual(fresh.id, source.id);
            assert.deepEqual(await fresh.files.list("."), []);
            const baseBundle = await source.files.read("base.bundle");
            const artifactBundle = await source.files.read("artifact.bundle");
            await source.destroy();
            await fresh.files.write("base.bundle", baseBundle);
            await checked(fresh, "git", "clone", "base.bundle", "work");
            const restored = (...args: string[]) => checked(fresh, "git", "-C", "work", ...args);
            await restored("checkout", "--detach", base);
            assert.equal(await restored("rev-parse", "HEAD"), base);
            await fresh.files.write("artifact.bundle", artifactBundle);
            await restored("fetch", "../artifact.bundle", "refs/heads/main");
            assert.equal(await restored("rev-parse", "FETCH_HEAD"), artifact);
            await restored(
              "-c",
              "user.name=Sandbox Fixture",
              "-c",
              "user.email=fixture@example.invalid",
              "cherry-pick",
              artifact,
            );
            assert.equal(await restored("rev-parse", "HEAD^{tree}"), tree);
          } finally {
            await fresh.destroy();
          }
        }),
      timeout,
    );

    for (const capability of Object.keys(noCapabilities) as Capability[]) {
      if (!capabilities[capability]) {
        it.skip(`${capability} (unsupported by provider)`, () => {});
        continue;
      }
      it(
        `${capability} (advertised by provider)`,
        async () => {
          const check = options.capabilityChecks?.[capability];
          assert(check, `Provide a conformance check for advertised capability: ${capability}`);
          await withSandbox(
            check.verify,
            typeof check.spec === "function" ? await check.spec() : check.spec,
          );
        },
        timeout,
      );
    }
  });
}

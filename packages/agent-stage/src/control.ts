import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ControlDirective, ControlRef, ControlReply } from "@agentrail/workflow";
import { canScanControlLines, type SecretGuard } from "./secrets.ts";

/** Implemented only by an isolated sandbox driver that proves its entire writable process tree stopped. */
export interface ControlDriver {
  pause(): Promise<void>;
  quiesce(): Promise<void>;
  resume(): Promise<void>;
  submit(): Promise<void>;
  destroy(): Promise<void>;
  /** Durable compare-and-set scoped to lease, control and sequence, before spawning. */
  reserve(ref: ControlRef, seq: number): Promise<boolean>;
  exec(
    command: string,
    signal: AbortSignal,
  ): Promise<{ output: AsyncIterable<Uint8Array>; exit: Promise<number> }>;
}

const MAX_OUTPUT = 1024 * 1024;
const WINDOW = 16 * 1024;
export function commandControlCapability(
  mode: "solo" | "team",
  isolated: boolean,
  driver?: ControlDriver,
) {
  return mode === "team" && isolated && driver ? { commandControl: true as const } : {};
}

/** Stream complete safe lines. A multiline credential, private-key block or unknown
 * guard retains the bounded remainder until it can be inspected as a unit. */
export async function auditOutput(
  stream: AsyncIterable<Uint8Array>,
  guard: SecretGuard,
  write: (chunk: number, text: string) => Promise<void>,
  signal: AbortSignal,
) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "",
    bytes = 0,
    recorded = 0,
    chunk = 0,
    privateBlock = false;
  function inspect(text: string) {
    const plain = stripVTControlCharacters(text);
    for (const character of plain) {
      const n = character.charCodeAt(0);
      if ((n < 32 && ![9, 10, 13].includes(n)) || (n >= 127 && n <= 159))
        throw Error("Uninspectable command output.");
    }
    return plain;
  }
  async function emit(plain: string) {
    const data = Buffer.from(guard.redact(plain));
    recorded += data.length;
    if (recorded > MAX_OUTPUT) throw Error("Control output limit exceeded.");
    for (let start = 0; start < data.length; ) {
      signal.throwIfAborted();
      let end = Math.min(start + WINDOW, data.length);
      while (end < data.length && ((data[end] ?? 0) & 192) === 128) end--;
      await write(++chunk, data.toString("utf8", start, end));
      start = end;
    }
  }
  for await (const part of stream) {
    signal.throwIfAborted();
    bytes += part.length;
    if (bytes > MAX_OUTPUT) throw Error("Control output limit exceeded.");
    const next = decoder.decode(part, { stream: true });
    pending += next;
    if (privateBlock || !canScanControlLines(guard) || !next.includes("\n")) continue;
    const end = pending.lastIndexOf("\n") + 1;
    const plain = inspect(pending.slice(0, end));
    // The general credential-shape guard also recognizes PEM content spanning newlines.
    if (plain.includes("-----BEGIN")) {
      privateBlock = true;
      continue;
    }
    await emit(plain);
    pending = pending.slice(end);
  }
  await emit(inspect(pending + decoder.decode()));
}
export function controlWorker(
  driver: ControlDriver,
  guard: SecretGuard,
  reply: (msg: ControlReply) => Promise<void>,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hold: ControlRef | undefined;
  let execution: AbortController | undefined;
  let running: Promise<void> | undefined;
  let closed = false;
  let destroyed: Promise<void> | undefined;
  let quiesced = false;
  function clear() {
    if (timer) clearTimeout(timer);
    timer = undefined;
  }
  async function terminate() {
    closed = true;
    clear();
    execution?.abort();
    destroyed ??= driver.destroy();
    await destroyed;
  }
  function deadline(remainingMs: number) {
    clear();
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
      void terminate().catch(() => {});
      return;
    }
    timer = setTimeout(() => {
      void terminate().catch(() => {});
    }, remainingMs);
  }
  async function execute(
    d: Extract<ControlDirective, { op: "exec" }>,
    ref: ControlRef,
    abort: AbortController,
  ) {
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]);
    const kill = () => {
      void driver
        .quiesce()
        .catch(terminate)
        .catch(() => {});
    };
    signal.addEventListener("abort", kill, { once: true });
    try {
      if (
        !d.command.trim() ||
        Buffer.byteLength(d.command) > 4096 ||
        guard.redact(d.command) !== d.command ||
        !(await driver.reserve(ref, d.seq))
      )
        throw Error("Unsafe or ambiguous command.");
      signal.throwIfAborted();
      const p = await driver.exec(d.command, signal);
      const [exitCode] = await Promise.all([
        p.exit,
        auditOutput(
          p.output,
          guard,
          (chunk, text) => reply({ ...ref, op: "output", seq: d.seq, chunk, text }),
          signal,
        ),
      ]);
      signal.throwIfAborted();
      await driver.quiesce();
      await reply({ ...ref, op: "done", seq: d.seq, exitCode });
    } catch {
      if (!abort.signal.aborted) {
        await terminate();
        await reply({ ...ref, op: "failed" });
      }
    } finally {
      signal.removeEventListener("abort", kill);
    }
  }
  async function directive(d: ControlDirective, remainingMs: number) {
    if (closed) throw Error("Attempt ended.");
    const ref = { leaseId: d.leaseId, controlId: d.controlId };
    try {
      if (d.op === "pause" && !hold) {
        hold = ref;
        quiesced = false;
        deadline(remainingMs);
        await driver.pause();
        if (closed) throw Error("Expired");
        await reply({ ...ref, op: "paused" });
        return;
      }
      if (hold?.controlId !== ref.controlId || hold.leaseId !== ref.leaseId)
        throw Error("Stale control directive.");
      switch (d.op) {
        case "exec": {
          if (running || quiesced) throw Error("Another writer is active.");
          deadline(remainingMs);
          execution = new AbortController();
          running = execute(d, ref, execution)
            .catch(terminate)
            .finally(() => {
              running = undefined;
              execution = undefined;
            });
          void running.catch(() => {});
          return;
        }
        case "quiesce":
          execution?.abort();
          await driver.quiesce();
          await running;
          quiesced = true;
          await reply({ ...ref, op: "quiesced" });
          return;
        case "resume":
        case "submit":
          if (!quiesced) throw Error("Unconfirmed quiescence.");
          clear();
          await driver[d.op]();
          hold = undefined;
          return;
        default:
          throw Error("Unexpected pause.");
      }
    } catch {
      await terminate();
      await reply({ ...ref, op: "failed" });
    }
  }
  return { directive, deadline, terminate, held: () => !!hold && !closed };
}

/** Runs alongside the ordinary lease heartbeat. A lost poll reply never advances our cursor;
 * a repeated exec delivery is closed as ambiguous by the coordinator's dispatch receipt. */
export async function runControlPolls(options: {
  driver: ControlDriver;
  guard: SecretGuard;
  signal: AbortSignal;
  poll(
    after: number,
    waitMs: number,
    signal: AbortSignal,
  ): Promise<import("@agentrail/workflow").ControlPoll>;
  reply(reply: ControlReply): Promise<void>;
  /** Conservative conversion from a coordinator deadline to a local duration. */
  remaining(expiresAt: number): number;
}) {
  const worker = controlWorker(options.driver, options.guard, options.reply);
  let cursor = 0;
  const terminate = () => {
    void worker.terminate().catch(() => {});
  };
  options.signal.addEventListener("abort", terminate, { once: true });
  try {
    while (!options.signal.aborted) {
      const r = await options.poll(cursor, 10_000, options.signal);
      const remaining =
        r.expiresAt === undefined
          ? 0
          : options.remaining(Math.min(r.expiresAt, r.maxExpiresAt ?? r.expiresAt));
      if (r.directive) await worker.directive(r.directive, remaining);
      else if (r.expiresAt !== undefined && worker.held()) worker.deadline(remaining);
      cursor = r.cursor;
    }
  } finally {
    options.signal.removeEventListener("abort", terminate);
    await worker.terminate();
  }
}

/** The lifecycle adapter proves the sandbox has one writer and journals reservations.
 * The shell gets a replacement environment and shares one ordered pipe for stdout/stderr. */
export function sandboxControlDriver(
  sandbox: import("@agentrail/sandbox").Sandbox,
  lifecycle: Omit<ControlDriver, "exec">,
): ControlDriver {
  return {
    ...lifecycle,
    async exec(command, signal) {
      signal.throwIfAborted();
      const proc = await sandbox.exec(
        ["sh", "-c", 'exec 2>&1; exec sh -c "$1"', "factory-control", command],
        {
          env: { PATH: "/usr/local/bin:/usr/bin:/bin", TERM: "dumb" },
          envMode: "replace",
          cwd: ".",
          timeoutMs: 60000,
          stdin: "",
        },
      );
      const kill = () => {
        void proc.kill("SIGKILL").catch(() => {});
      };
      signal.addEventListener("abort", kill, { once: true });
      if (signal.aborted) kill();
      const stderr = (async () => {
        for await (const bytes of proc.stderr)
          if (bytes.length) throw Error("Could not capture ordered control output.");
      })();
      const exit = Promise.all([proc.exit, stderr])
        .then(([result]) => {
          if (result.reason !== "exit") throw Error("Control command interrupted.");
          return result.code;
        })
        .finally(() => signal.removeEventListener("abort", kill));
      return { output: proc.stdout, exit };
    },
  };
}

/** Reserve before spawning in a private worker directory that survives process restart.
 * A crash while creating the receipt consumes the sequence just like a lost reply. */
export function controlReceipts(directory: string): ControlDriver["reserve"] {
  return async (ref, seq) => {
    const id = createHash("sha256")
      .update(JSON.stringify([ref.leaseId, ref.controlId, seq]))
      .digest("hex");
    let receipt: Awaited<ReturnType<typeof open>>;
    try {
      receipt = await open(join(directory, id), "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    try {
      await receipt.sync();
    } finally {
      await receipt.close();
    }
    const parent = await open(directory, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
    return true;
  };
}

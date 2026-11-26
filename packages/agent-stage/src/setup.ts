/**
 * The runner's `setup` commands in an agent's checkout (P1-41).
 *
 * A runner's `spec.setup` prepares a fresh checkout: this repository's copies prebuilt
 * `node_modules` trees out of the image, because a sandbox has no network to install them
 * with. The verifier runs the same commands before its gates, so an agent whose checkout has
 * had them can run the tests, lint and typecheck the gates will run.
 *
 * Setup prepares the checkout; it is not part of the change. What it leaves untracked is added
 * to `.git/info/exclude`, so neither the factory's commit nor the agent's `git status` picks it
 * up, and an attempt whose setup changed a tracked file fails.
 */
import type { Sandbox } from "@agentrail/sandbox";
import { type CommandResult, OUTPUT_LIMIT, tail } from "./commands.ts";
import { fail, messageOf, ok, type StageError, type Step } from "./errors.ts";
import { type Git, head, REPO_DIR } from "./git.ts";

/** Every way the setup step ends an attempt, a timeout included. */
export const SETUP_FAILED = "runner_setup_failed";
/** One setup command. Copying or installing dependencies takes minutes, not the 2 min of other I/O. */
export const DEFAULT_SETUP_MS = 600_000;
/** How long the sandbox gets to stop a command at its limit before the attempt gives up on it. */
export const SETUP_GRACE_MS = 10_000;
/** The end of each of a setup command's streams that is kept, in characters. */
export const SETUP_OUTPUT_LIMIT = 64 * 1024;
/** As the verifier says it (its `RUNNER_IMAGE_HINT`), without the Python its own tooling needs. */
export const RUNNER_IMAGE_HINT = "Configure a runner image with the repository's tools";

const EXCLUDE_FILE = `${REPO_DIR}/.git/info/exclude`;
const EXCLUDE_READ_LIMIT = 4 * 1024 * 1024;
const TAIL_LINES = 8;
const TAIL_CHARS = 1000;
const LISTED_PATHS = 5;

/** The attempt's step while a command runs, and the name a timeout reports. */
export function setupStep(index: number, total: number): string {
  return `runner setup command ${index + 1} of ${total}`;
}

/** Terminal colours and cursor movement, then every other control character but the line ends. */
function plain(text: string): string {
  return (
    text
      // biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
      .replace(/\r/g, "\n")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
  );
}

function lastLines(text: string, redact: (text: string) => string): string {
  // Redact before cutting: a cut can leave half a secret, which no pattern matches.
  const lines = tail(plain(redact(text)), TAIL_LINES);
  return lines.length > TAIL_CHARS ? `…${lines.slice(-TAIL_CHARS)}` : lines;
}

/** The last lines of what a setup command printed, redacted, for a failure message. */
export function outputTail(result: CommandResult, redact: (text: string) => string): string {
  const parts = [
    ["stderr", lastLines(result.stderr, redact)],
    ["stdout", lastLines(result.stdout, redact)],
  ].filter(([, text]) => text);
  if (parts.length === 0) return "It printed nothing.";
  return `Last output: ${parts.map(([name, text]) => `${name}: ${text}`).join("; ")}`;
}

/**
 * Why a setup command ends the attempt, or `undefined` when it exited 0.
 *
 * Whether another attempt is worth it (the workflow allows one per stage, and a setup retry
 * spends no model tokens):
 * - Exit 126 or 127 is the shell saying the tool is not executable or not there. The next
 *   sandbox comes from the same image, so it would fail the same way: not retryable.
 * - Any other exit code is retryable. Setup mostly copies or installs dependencies, and what
 *   fails in a runner that worked yesterday is transient: a registry behind the runner's
 *   egress allowlist, a full disk, a slow volume. A command that is simply wrong costs one more
 *   sandbox before the run fails with the same message.
 * - A timeout, a kill or a command the sandbox could not start is sandbox trouble, retryable
 *   like every other step's.
 */
export function setupFailure(input: {
  runner: string;
  index: number;
  total: number;
  result: CommandResult;
  timeoutMs: number;
  redact: (text: string) => string;
}): StageError | undefined {
  const { result } = input;
  if (result.code === 0) return undefined;
  const what = `runner ${input.runner} setup command ${input.index + 1} of ${input.total}`;
  if (result.error !== undefined) {
    return {
      code: SETUP_FAILED,
      message: `${what} could not start: ${input.redact(result.error)}`,
      retryable: true,
    };
  }
  const output = outputTail(result, input.redact);
  if (result.reason === "timeout") {
    return {
      code: SETUP_FAILED,
      message: `${what} timed out after ${seconds(input.timeoutMs)}. ${output}`,
      retryable: true,
    };
  }
  if (result.code === null) {
    return {
      code: SETUP_FAILED,
      message: `${what} was killed before it finished. ${output}`,
      retryable: true,
    };
  }
  if (result.code === 126 || result.code === 127) {
    return {
      code: SETUP_FAILED,
      message: `${what} could not execute (exit code ${result.code}). ${RUNNER_IMAGE_HINT}. ${output}`,
      retryable: false,
    };
  }
  return {
    code: SETUP_FAILED,
    message: `${what} failed with exit code ${result.code}. ${output}`,
    retryable: true,
  };
}

/** `1.5 s`, for a note or a message. */
export function seconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1).replace(/\.0$/, "")} s`;
}

export type SetupChanges = {
  /** Paths git does not track and does not ignore. */
  untracked: string[];
  /** Tracked paths that were modified, deleted, renamed or staged. */
  tracked: string[];
};

/** Reads `git status --porcelain=v1 -z`. */
export function parseStatus(porcelain: string): SetupChanges {
  const untracked: string[] = [];
  const tracked: string[] = [];
  const entries = porcelain.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] as string;
    if (entry.length < 4) continue;
    const path = entry.slice(3);
    if (entry.startsWith("??")) {
      untracked.push(path);
      continue;
    }
    tracked.push(path);
    // A rename or a copy is followed by the path it came from.
    if (entry[0] === "R" || entry[0] === "C") i++;
  }
  return { untracked, tracked };
}

/**
 * The `.git/info/exclude` line for exactly one path from the repository root. A pattern
 * can't hold a line break, so `?` stands in for one.
 */
export function excludePattern(path: string): string {
  const escaped = path
    .replace(/[\\*?[\]]/g, "\\$&")
    .replace(/[\r\n]/g, "?")
    .replace(/ +$/, (spaces) => "\\ ".repeat(spaces.length));
  return `/${escaped}`;
}

function listed(paths: readonly string[]): string {
  const shown = paths.slice(0, LISTED_PATHS).map((path) => plain(path).slice(0, 200));
  const more = paths.length - shown.length;
  return `${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/**
 * After the setup commands: fails if they changed the repository, and otherwise appends
 * every untracked path they left to `.git/info/exclude`. Returns how many it excluded.
 *
 * Ignored paths (`node_modules/` in most repositories) are not listed and need no line.
 * Nothing here is retryable: the same commands on the same commit leave the same files.
 */
export async function excludeSetupFiles(
  sandbox: Sandbox,
  git: Git,
  input: { runner: string; start: string },
): Promise<Step<number>> {
  const unchanged = "setup must not change the repository, only add untracked or ignored files";
  const current = await head(git);
  if (!current.ok) return current;
  if (current.value !== input.start) {
    return fail(
      SETUP_FAILED,
      `runner ${input.runner} setup moved the checkout to ${current.value}: ${unchanged}`,
      false,
    );
  }
  const status = (untracked: "all" | "normal") =>
    git(["status", "--porcelain=v1", "-z", `--untracked-files=${untracked}`]);
  // Every file by name, so that only what setup made is excluded. A tree too large to list
  // that way (a vendored directory the repository does not ignore) is excluded by directory.
  let listing = await status("all");
  if (listing.code === 0 && listing.stdout.length >= OUTPUT_LIMIT) listing = await status("normal");
  if (listing.code !== 0) {
    return fail(
      "git_failed",
      `git status failed after runner setup: ${listing.error ?? (tail(listing.stderr) || `exit ${listing.code}`)}`,
      true,
    );
  }
  if (listing.stdout.length >= OUTPUT_LIMIT) {
    return fail(
      SETUP_FAILED,
      `runner ${input.runner} setup left more untracked paths than can be excluded from the change. Add what it creates to .gitignore`,
      false,
    );
  }
  const changes = parseStatus(listing.stdout);
  if (changes.tracked.length > 0) {
    return fail(
      SETUP_FAILED,
      `runner ${input.runner} setup changed tracked files (${listed(changes.tracked)}): ${unchanged}`,
      false,
    );
  }
  if (changes.untracked.length === 0) return ok(0);
  try {
    const bytes = await sandbox.files.read(EXCLUDE_FILE, EXCLUDE_READ_LIMIT);
    // A longer file would come back cut, and writing it back would drop its other lines.
    if (bytes.byteLength >= EXCLUDE_READ_LIMIT) throw new Error("the exclude file is too large");
    let existing = new TextDecoder().decode(bytes);
    if (existing && !existing.endsWith("\n")) existing += "\n";
    const lines = [
      "# Left by the runner's setup commands. Not part of the change.",
      ...changes.untracked.map(excludePattern),
    ];
    await sandbox.files.write(
      EXCLUDE_FILE,
      new TextEncoder().encode(`${existing}${lines.join("\n")}\n`),
    );
  } catch (error) {
    return fail(
      "sandbox_failed",
      `can't exclude the runner setup's files from git: ${messageOf(error)}`,
      true,
    );
  }
  return ok(changes.untracked.length);
}

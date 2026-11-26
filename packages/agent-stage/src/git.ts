/**
 * Git inside the sandbox, through the git proxy session's remote URL. The
 * sandbox never holds a forge credential: the URL works for one repository,
 * pushes only to the session's refs, and dies when the session closes.
 */
import type { Sandbox } from "@agentrail/sandbox";
import { type CommandResult, runCommand, tail } from "./commands.ts";
import { fail, ok, type Step } from "./errors.ts";

export const REPO_DIR = "repo";
/** Where the agent writes its outputs, relative to the checkout. Never committed. */
export const OUTPUT_DIR = ".factory-out";

export type Git = (args: readonly string[], stdin?: string) => Promise<CommandResult>;

export function gitIn(
  sandbox: Sandbox,
  options: {
    env: Readonly<Record<string, string>>;
    signal: AbortSignal;
    redact: (text: string) => string;
  },
): Git {
  return async (args, stdin) => {
    const result = await runCommand(
      sandbox,
      // Hooks never run for the factory's own git commands, whatever the agent installed.
      ["git", "-c", "core.hooksPath=/dev/null", ...args],
      {
        cwd: REPO_DIR,
        env: options.env,
        signal: options.signal,
        ...(stdin !== undefined ? { stdin } : {}),
      },
    );
    return {
      ...result,
      stdout: result.stdout,
      stderr: options.redact(result.stderr),
      ...(result.error !== undefined ? { error: options.redact(result.error) } : {}),
    };
  };
}

function why(result: CommandResult): string {
  return result.error ?? (tail(result.stderr) || `exit ${result.code}`);
}

export function fullRef(ref: string): string {
  return ref.startsWith("refs/") ? ref : `refs/heads/${ref}`;
}

export type CheckoutInput = {
  remoteUrl: string;
  baseRef: string;
  baseSha: string;
  /** The ref this attempt pushes to; a previous attempt's work may already be there. */
  pushRef?: string;
  /** The local branch to work on. */
  branch: string;
};

export type Checkout = {
  /** The commit the agent starts from: the base, or the previous attempt's head. */
  start: string;
  /** Set when the checkout continues an earlier attempt's pushed work. */
  continued?: string;
};

/**
 * `git init` in `repo/` (which must exist), fetch the base commit through the
 * session, and check out the working branch. The remote is `origin`, so the
 * agent can fetch more through the same session.
 */
export async function checkout(
  sandbox: Sandbox,
  git: Git,
  input: CheckoutInput,
): Promise<Step<Checkout>> {
  const format = input.baseSha.length === 64 ? "sha256" : "sha1";
  const init = await git(["init", "-q", "--template=", `--object-format=${format}`, "."]);
  if (init.code !== 0) return fail("git_failed", `git init failed: ${why(init)}`, true);
  const remote = await git(["remote", "add", "origin", input.remoteUrl]);
  if (remote.code !== 0) return fail("git_failed", `git remote add failed: ${why(remote)}`, true);

  // Fetching a commit by id works on GitHub and through the proxy; fall back to the base ref.
  let fetched = await git(["fetch", "-q", "--no-tags", "origin", input.baseSha]);
  if (fetched.code !== 0) {
    const ref = fullRef(input.baseRef);
    fetched = await git(["fetch", "-q", "--no-tags", "origin", `+${ref}:refs/remotes/origin/base`]);
    if (fetched.code !== 0) {
      return fail("git_fetch_failed", `can't fetch the base revision: ${why(fetched)}`, true);
    }
  }
  const base = await git(["rev-parse", "--verify", "-q", `${input.baseSha}^{commit}`]);
  if (base.code !== 0 || base.stdout.trim() !== input.baseSha) {
    return fail(
      "base_not_found",
      `the base commit ${input.baseSha} is not in the repository (base ref ${input.baseRef})`,
      false,
    );
  }

  let start = input.baseSha;
  let continued: string | undefined;
  if (input.pushRef) {
    const previous = await remoteTip(git, input.remoteUrl, input.pushRef);
    if (!previous.ok) return previous;
    if (previous.value) {
      const fetch = await git(["fetch", "-q", "--no-tags", "origin", input.pushRef]);
      if (fetch.code !== 0)
        return fail("git_fetch_failed", `can't fetch the previous push: ${why(fetch)}`, true);
      const tip = await git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
      if (tip.code !== 0 || tip.stdout.trim() !== previous.value)
        return fail("git_fetch_failed", "the previous push changed during checkout", true);
      const descends = await git(["merge-base", "--is-ancestor", input.baseSha, previous.value]);
      if (descends.code !== 0)
        return fail(
          "history_rewritten",
          "the previous push does not descend from the pinned base",
          false,
        );
      start = previous.value;
      continued = previous.value;
    }
  }
  const branch = await git(["checkout", "-q", "-B", input.branch, start]);
  if (branch.code !== 0) return fail("git_failed", `git checkout failed: ${why(branch)}`, true);
  try {
    await sandbox.files.write(
      `${REPO_DIR}/.git/info/exclude`,
      new TextEncoder().encode(`/${OUTPUT_DIR}/\n`),
    );
  } catch {
    return fail("sandbox_failed", "can't exclude the output directory from git", true);
  }
  return ok(continued ? { start, continued } : { start });
}

/** Paths the working tree changed, outside the output directory. */
export async function changedPaths(git: Git): Promise<Step<string[]>> {
  const status = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (status.code !== 0) return fail("git_failed", `git status failed: ${why(status)}`, true);
  const paths = status.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3))
    .filter((path) => path !== OUTPUT_DIR && !path.startsWith(`${OUTPUT_DIR}/`));
  return ok(paths);
}

export async function head(git: Git): Promise<Step<string>> {
  const result = await git(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
  if (result.code !== 0) return fail("git_failed", `git rev-parse failed: ${why(result)}`, true);
  return ok(result.stdout.trim());
}

/**
 * Commits whatever the agent left uncommitted (the factory bot's identity,
 * the given message) and returns the new head. A clean tree keeps the head.
 * The head must descend from `base`: the agent may commit, but not rewrite
 * history below the base.
 */
/**
 * The agent's `commit-msg` hook. Every commit the agent makes carries a DCO sign-off by its
 * committer, the factory's bot, as `git commit -s` would write it; an identical one is left
 * alone. It runs only for the agent's own git: the factory's commands set `core.hooksPath` to
 * /dev/null.
 */
export const SIGN_OFF_HOOK = `#!/bin/sh
# Written by the factory: a DCO sign-off by the committer on every commit made in this sandbox.
ident=$(git var GIT_COMMITTER_IDENT) || exit 1
exec git interpret-trailers --in-place --if-exists addIfDifferent --trailer "Signed-off-by: \${ident% * *}" "$1"
`;

export async function commitAll(
  git: Git,
  input: { base: string; message: string; identity: { name: string; email: string } },
): Promise<Step<string>> {
  const changed = await changedPaths(git);
  if (!changed.ok) return changed;
  if (changed.value.length > 0) {
    // The output directory is excluded (.git/info/exclude); drop it if the agent forced it in.
    const add = await git(["add", "-A"]);
    if (add.code !== 0) return fail("git_failed", `git add failed: ${why(add)}`, true);
    const unstage = await git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", OUTPUT_DIR]);
    if (unstage.code !== 0) return fail("git_failed", `git rm failed: ${why(unstage)}`, true);
    const commit = await git(
      [
        "-c",
        `user.name=${input.identity.name}`,
        "-c",
        `user.email=${input.identity.email}`,
        "commit",
        "-q",
        "--no-verify",
        "--no-gpg-sign",
        // A DCO sign-off by the committer, the factory's bot (the agent's own commits get one from
        // the sandbox's commit-msg hook, `signOffHook`).
        "--signoff",
        "-F",
        "-",
      ],
      input.message,
    );
    if (commit.code !== 0) return fail("git_failed", `git commit failed: ${why(commit)}`, true);
  }
  const current = await head(git);
  if (!current.ok) return current;
  const descends = await git(["merge-base", "--is-ancestor", input.base, current.value]);
  if (descends.code !== 0) {
    return fail(
      "history_rewritten",
      `the branch head ${current.value} does not descend from the base ${input.base}`,
      false,
    );
  }
  return ok(current.value);
}

/** Exit 2 distinguishes an absent ref from a transport or authentication failure. */
export async function remoteTip(
  git: Git,
  url: string,
  ref: string,
): Promise<Step<string | undefined>> {
  const result = await git(["ls-remote", "--refs", "--exit-code", url, ref]);
  if (result.code === 2) return ok(undefined);
  if (result.code !== 0)
    return fail("git_fetch_failed", `can't read the push ref: ${why(result)}`, true);
  const [sha, name] = result.stdout.trimEnd().split("\t");
  if (!sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) || name !== ref)
    return fail("git_fetch_failed", "unexpected push ref advertisement", true);
  return ok(sha);
}

/** Update exactly the remote tip observed at checkout (empty means create only). */
export async function push(
  git: Git,
  input: { remoteUrl: string; ref: string; expected: string | undefined },
): Promise<CommandResult> {
  return git([
    "push",
    "-q",
    "--no-verify",
    `--force-with-lease=${input.ref}:${input.expected ?? ""}`,
    input.remoteUrl,
    `HEAD:${input.ref}`,
  ]);
}

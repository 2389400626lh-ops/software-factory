/**
 * The DCO rule, checked where the factory pushes.
 *
 * CI refuses a pull request unless every non-merge commit carries a `Signed-off-by:` trailer
 * with its author's email (`scripts/ci/dco-check.sh`). The sandbox's `commit-msg` hook
 * (`SIGN_OFF_HOOK`) signs commits off as their committer, the factory's bot, but it is not a
 * guarantee: `git commit --no-verify` skips it, and a commit by another author (a cherry-pick,
 * `--author`) needs that author's sign-off, not the bot's. So the push is where the rule is
 * enforced, on exactly the commits about to leave the sandbox:
 *
 * - a commit by the bot with no sign-off gets one, by rewriting it and what follows it. Nothing
 *   of it has been pushed yet, so nobody has the old commits;
 * - a commit by anyone else fails the attempt. The factory does not sign off for another person.
 */
import { tail } from "./commands.ts";
import { fail, ok, type StageError, type Step } from "./errors.ts";
import { type Git, LISTING_LIMIT } from "./git.ts";

/** A commit that the repository's DCO check would refuse, and the factory can't sign off. */
export const SIGN_OFF_MISSING = "sign_off_missing";

const LISTED_COMMITS = 5;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
/** One record per commit: id, author email, author name, subject, sign-off values. */
const FORMAT = "%H%x00%ae%x00%an%x00%s%x00%(trailers:key=Signed-off-by,valueonly)%x00";
const FIELDS = 5;

export type SignOffCommit = {
  sha: string;
  authorEmail: string;
  authorName: string;
  subject: string;
  /** Whether the commit passes the rule. */
  signedOff: boolean;
};

/** `tr '[:upper:]' '[:lower:]'` as the CI script's shell runs it: ASCII letters only. */
function lower(text: string): string {
  return text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

/**
 * The rule of `scripts/ci/dco-check.sh` for one commit: `<author email>` appears in the values
 * of its `Signed-off-by` trailers, whatever the case. `signOffs` is what
 * `%(trailers:key=Signed-off-by,valueonly)` prints.
 */
export function signedOffByAuthor(authorEmail: string, signOffs: string): boolean {
  return lower(signOffs).includes(`<${lower(authorEmail)}>`);
}

function why(result: { code: number | null; stderr: string; error?: string }): string {
  return result.error ?? (tail(result.stderr) || `exit ${result.code}`);
}

/** Every non-merge commit in `base..head`, as the CI script walks them, newest first. */
export async function signOffCommits(
  git: Git,
  base: string,
  head: string,
): Promise<Step<SignOffCommit[]>> {
  const log = await git(
    ["log", "--no-merges", "--no-show-signature", `--format=${FORMAT}`, `${base}..${head}`],
    undefined,
    { outputLimit: LISTING_LIMIT },
  );
  if (log.code !== 0) return fail("git_failed", `git log failed: ${why(log)}`, true);
  if (log.stdout.length >= LISTING_LIMIT) {
    return fail(
      "git_failed",
      "the change has more commits than can be checked for sign-offs",
      false,
    );
  }
  const fields = log.stdout.split("\0");
  const commits: SignOffCommit[] = [];
  for (let i = 0; i + FIELDS < fields.length; i += FIELDS) {
    const [id, authorEmail, authorName, subject, signOffs] = fields.slice(i, i + FIELDS) as [
      string,
      string,
      string,
      string,
      string,
    ];
    // Each record ends with a line break, which starts the next one's first field.
    const sha = id.replace(/^\n/, "");
    if (!SHA.test(sha)) return fail("git_failed", "unexpected git log output", true);
    commits.push({
      sha,
      authorEmail,
      authorName,
      subject,
      signedOff: signedOffByAuthor(authorEmail, signOffs),
    });
  }
  return ok(commits);
}

/** Terminal control characters out, and no longer than a line of a message should be. */
function shown(text: string, limit: number): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

function named(commit: SignOffCommit): string {
  return `${commit.sha.slice(0, 12)} ("${shown(commit.subject, 72)}") by ${shown(commit.authorName, 80)} <${shown(commit.authorEmail, 120)}>`;
}

function refusal(
  commits: readonly SignOffCommit[],
  reason: string,
): { ok: false; error: StageError } {
  const listed = commits.slice(0, LISTED_COMMITS).map(named).join(", ");
  const more = commits.length - Math.min(commits.length, LISTED_COMMITS);
  const which = `${commits.length === 1 ? "commit" : "commits"} ${listed}${more > 0 ? ` and ${more} more` : ""}`;
  const verb = commits.length === 1 ? "has" : "have";
  return fail(
    SIGN_OFF_MISSING,
    `${which} ${verb} no Signed-off-by from ${commits.length === 1 ? "its" : "their"} author, which the repository's DCO check requires on every commit. ${reason}`,
    false,
  );
}

/**
 * Makes `base..head` pass the DCO rule before it is pushed, and returns the head to push.
 *
 * `head` must be the checkout's HEAD. `pushed` is the tip an earlier attempt already pushed:
 * commits up to it are checked like the rest, but never rewritten.
 */
export async function signOffHistory(
  git: Git,
  input: {
    base: string;
    head: string;
    identity: { name: string; email: string };
    pushed?: string;
  },
): Promise<Step<{ head: string; added: number }>> {
  const commits = await signOffCommits(git, input.base, input.head);
  if (!commits.ok) return commits;
  const missing = commits.value.filter((commit) => !commit.signedOff);
  if (missing.length === 0) return ok({ head: input.head, added: 0 });

  const own = (commit: SignOffCommit) => lower(commit.authorEmail) === lower(input.identity.email);
  const others = missing.filter((commit) => !own(commit));
  if (others.length > 0) {
    return refusal(
      others,
      "The factory signs off only its own commits, never for another author. The author must sign off (`git commit --amend --signoff`, or `git rebase --signoff`), or the change must leave the commit out.",
    );
  }
  if (input.pushed !== undefined && input.pushed !== input.base) {
    const earlier = await git(["rev-list", `${input.base}..${input.pushed}`], undefined, {
      outputLimit: LISTING_LIMIT,
    });
    if (earlier.code !== 0) return fail("git_failed", `git rev-list failed: ${why(earlier)}`, true);
    const pushed = new Set(earlier.stdout.split("\n"));
    const published = missing.filter((commit) => pushed.has(commit.sha));
    if (published.length > 0) {
      return refusal(
        published,
        "An earlier attempt already pushed it, so the factory won't rewrite it. Sign it off on the pushed branch (`git rebase --signoff`, then force-push), or start the run again.",
      );
    }
  }

  const rewritten = await rewrite(git, {
    base: input.base,
    head: input.head,
    signOff: new Set(missing.map((commit) => commit.sha)),
    trailer: `Signed-off-by: ${input.identity.name} <${input.identity.email}>`,
  });
  if (!rewritten.ok) {
    return rewritten.error.code === SIGN_OFF_MISSING
      ? refusal(missing, rewritten.error.message)
      : rewritten;
  }
  // The rule decides, not the rewrite: check what will be pushed.
  const after = await signOffCommits(git, input.base, rewritten.value);
  if (!after.ok) return after;
  const still = after.value.filter((commit) => !commit.signedOff);
  if (still.length > 0) {
    return refusal(still, "The factory added its sign-off and git still does not read one.");
  }
  const moved = await git(["reset", "--soft", rewritten.value]);
  if (moved.code !== 0) return fail("git_failed", `git reset failed: ${why(moved)}`, true);
  return ok({ head: rewritten.value, added: missing.length });
}

/**
 * Writes `base..head` again with `trailer` added to the commits in `signOff`, and returns the
 * new head. No ref moves.
 *
 * Each rewritten commit is its old object with only the message's trailer and the parent ids
 * changed: the tree, author, committer and dates stay, and merges keep their shape. A commit
 * that follows a rewritten one is written again for its new parent. An object that can't be
 * carried through exactly (its text is not UTF-8, or it is GPG-signed and the signature would
 * no longer hold) fails with `SIGN_OFF_MISSING` and the reason as its message.
 */
async function rewrite(
  git: Git,
  input: { base: string; head: string; signOff: ReadonlySet<string>; trailer: string },
): Promise<Step<string>> {
  const walk = await git(
    ["rev-list", "--topo-order", "--reverse", "--parents", `${input.base}..${input.head}`],
    undefined,
    { outputLimit: LISTING_LIMIT },
  );
  if (walk.code !== 0) return fail("git_failed", `git rev-list failed: ${why(walk)}`, true);
  if (walk.stdout.length >= LISTING_LIMIT) {
    return fail("git_failed", "the change has more commits than can be signed off", false);
  }
  const unexact = (sha: string, reason: string) =>
    fail(
      SIGN_OFF_MISSING,
      `The factory can't add its sign-off to ${sha.slice(0, 12)} without changing the commit otherwise: ${reason}. Sign the commits off before they are committed (the sandbox's commit-msg hook does, unless a commit skips it with --no-verify).`,
      false,
    );
  const replaced = new Map<string, string>();
  // Parents come before children, so a commit's new parents are known when it is reached.
  for (const line of walk.stdout.split("\n")) {
    if (line === "") continue;
    const [sha, ...parents] = line.split(" ") as [string, ...string[]];
    const signs = input.signOff.has(sha);
    if (!signs && !parents.some((parent) => replaced.has(parent))) continue;

    const object = await git(["cat-file", "commit", sha]);
    if (object.code !== 0) return fail("git_failed", `git cat-file failed: ${why(object)}`, true);
    // The object came through as text. Only if the same text hashes to the same id did it come
    // through whole, and only then is an edited copy the same commit otherwise.
    const same = await git(["hash-object", "-t", "commit", "--stdin"], object.stdout);
    if (same.code !== 0 || same.stdout.trim() !== sha) {
      return unexact(sha, "its text is not UTF-8, or it is too long");
    }
    const split = object.stdout.indexOf("\n\n");
    if (split === -1) return unexact(sha, "it has no message");
    const headers = object.stdout.slice(0, split);
    let message = object.stdout.slice(split + 2);
    if (/^gpgsig/m.test(headers)) return unexact(sha, "it is GPG-signed");
    if (signs) {
      const signed = await git(
        [
          "interpret-trailers",
          "--no-divider",
          "--if-exists",
          "addIfDifferent",
          "--if-missing",
          "add",
          "--trailer",
          input.trailer,
        ],
        message,
      );
      if (signed.code !== 0) {
        return fail("git_failed", `git interpret-trailers failed: ${why(signed)}`, true);
      }
      message = signed.stdout;
    }
    const reparented = headers.replace(/^parent ([a-f0-9]+)$/gm, (parent, old: string) =>
      replaced.has(old) ? `parent ${replaced.get(old)}` : parent,
    );
    const written = await git(
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      `${reparented}\n\n${message}`,
    );
    const id = written.stdout.trim();
    if (written.code !== 0 || !SHA.test(id)) {
      return fail("git_failed", `git hash-object failed: ${why(written)}`, true);
    }
    replaced.set(sha, id);
  }
  return ok(replaced.get(input.head) ?? input.head);
}

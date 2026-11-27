import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  type BranchIntegrator,
  type GitProxy,
  type GitSessionRequest,
  gitChangeHash,
  type IntegrationRequest,
} from "@agentrail/workflow";

export type GitBranchIntegratorOptions = {
  /** The coordinator's Git proxy and repository access configuration. */
  proxy: GitProxy;
  cloneUrl(repo: string): string;
  gitCredential(repo: string, signal: AbortSignal): ReturnType<GitSessionRequest["credential"]>;
  scratchDir?: string;
};

const run = promisify(execFile);
const component = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const sessionMs = 3 * 60_000;
const author = { name: "Factory", email: "factory@localhost" };

const fail = (code: string, message: string, retryable = false) => ({
  ok: false as const,
  error: { code, message, retryable },
});

function validRequest(request: IntegrationRequest): boolean {
  const { runId, stage, targetRef, baseSha, branches } = request;
  const prefix = `refs/heads/factory/${runId}/`;
  return (
    component.test(runId) &&
    component.test(stage.id) &&
    stage.branch === undefined &&
    targetRef === `${prefix}${stage.id}` &&
    oid.test(baseSha) &&
    branches.length > 0 &&
    branches.every(({ branch, change }) => {
      const g = change.git;
      return (
        /^b[1-9][0-9]*$/.test(branch) &&
        change.type === "git/change" &&
        g.ref === `${prefix}${branch}` &&
        g.repo === request.repo &&
        g.baseSha === baseSha &&
        oid.test(g.headSha) &&
        g.headSha.length === baseSha.length &&
        change.hash === gitChangeHash(g)
      );
    })
  );
}

function gitIn(cwd: string, signal: AbortSignal, remoteUrl?: string) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: cwd,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_AUTHOR_NAME: author.name,
    GIT_COMMITTER_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_EMAIL: author.email,
    // A retry rebuilds the same commit without saving anything from the scratch clone.
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    ...(remoteUrl === undefined
      ? {}
      : {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "remote.integration.url",
          GIT_CONFIG_VALUE_0: remoteUrl,
        }),
  };
  return async (...args: string[]) =>
    (
      await run(
        "git",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "protocol.allow=never",
          "-c",
          "protocol.http.allow=always",
          "-c",
          "http.followRedirects=false",
          ...args,
        ],
        { cwd, env, signal, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 },
      )
    ).stdout;
}

type Git = ReturnType<typeof gitIn>;

function hasExit(error: unknown, code: number): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function isAncestor(git: Git, ancestor: string, head: string): Promise<boolean> {
  try {
    await git("merge-base", "--is-ancestor", ancestor, head);
    return true;
  } catch (error) {
    if (hasExit(error, 1)) return false;
    throw error;
  }
}

async function remoteRefs(git: Git, refs: string[]): Promise<Map<string, string>> {
  const output = await git("ls-remote", "--refs", "--", "integration", ...refs);
  const heads = new Map<string, string>();
  for (const line of output.trimEnd().split("\n")) {
    const [sha, ref] = line.split("\t");
    if (sha && ref && oid.test(sha) && refs.includes(ref)) heads.set(ref, sha);
  }
  return heads;
}

function fetch(git: Git, refs: string[]) {
  return git("fetch", "--no-tags", "--no-recurse-submodules", "--", "integration", ...refs);
}

async function acquireCommits(git: Git, request: IntegrationRequest, refs: Map<string, string>) {
  if (refs.size > 0) await fetch(git, [...refs.keys()]);
  const ids = new Set([
    request.baseSha,
    ...request.branches.map((branch) => branch.change.git.headSha),
  ]);
  const missing = [];
  for (const sha of ids) {
    if ((await git("cat-file", "-t", sha).catch(() => "")).trim() !== "commit") missing.push(sha);
  }
  if (missing.length > 0) await fetch(git, missing);
  for (const sha of missing) {
    if ((await git("cat-file", "-t", sha)).trim() !== "commit") return false;
  }
  return true;
}

/** merge-tree -z emits the tree, names of unmerged paths, and structured conflict messages. */
function conflictPaths(stdout: string): string[] {
  const [, ...fields] = stdout.split("\0");
  const separator = fields.indexOf("");
  if (separator < 0) return [];
  const paths = new Set(fields.slice(0, separator));
  for (let i = separator + 1; i < fields.length - 1; ) {
    const count = Number(fields[i++]);
    if (!Number.isSafeInteger(count) || count < 0 || i + count + 2 >= fields.length) break;
    const type = fields[i + count];
    if (type?.startsWith("CONFLICT")) {
      for (const path of fields.slice(i, i + count)) {
        if (path) paths.add(path);
      }
    }
    i += count + 2;
  }
  return [...paths].sort();
}

async function mergeTree(git: Git, current: string, next: string) {
  try {
    const output = await git("merge-tree", "--write-tree", "--name-only", "-z", current, next);
    const tree = output.split("\0", 1)[0]?.trim();
    if (!tree || !oid.test(tree)) throw new Error("Missing merge tree");
    return { tree };
  } catch (error) {
    if (
      hasExit(error, 1) &&
      error instanceof Error &&
      "stdout" in error &&
      typeof error.stdout === "string"
    ) {
      const paths = conflictPaths(error.stdout);
      if (paths.length > 0) return { paths };
    }
    throw error;
  }
}

/** The coordinator merges accepted partition commits without creating a working tree. */
export function createGitBranchIntegrator(options: GitBranchIntegratorOptions): BranchIntegrator {
  return {
    async integrate(request, stop) {
      const signal = AbortSignal.any([stop, AbortSignal.timeout(sessionMs)]);
      let root: string | undefined;
      let sessionId: string | undefined;
      let failure = fail("clone_failed", "Could not prepare the scratch Git repository", true);
      try {
        if (!validRequest(request))
          return fail("invalid_integration", "Partition commits or integration refs are invalid");
        signal.throwIfAborted();
        root = await mkdtemp(join(options.scratchDir ?? tmpdir(), "factory-integrate-"));
        const local = gitIn(root, signal);
        try {
          await local("check-ref-format", request.targetRef);
        } catch (error) {
          if (hasExit(error, 1))
            return fail("invalid_integration", "The integration target is not a valid Git ref");
          throw error;
        }
        const format = request.baseSha.length === 64 ? "sha256" : "sha1";
        await local("init", "--bare", "--template=", `--object-format=${format}`, ".");

        failure = fail(
          "proxy_unavailable",
          "Could not open the integration Git proxy session",
          true,
        );
        sessionId = `gi:${randomUUID()}`;
        const session = await options.proxy.open({
          id: sessionId,
          runId: request.runId,
          stage: request.stage,
          repo: request.repo,
          upstream: options.cloneUrl(request.repo),
          pushRefs: [request.targetRef],
          credential: (refresh) =>
            options.gitCredential(request.repo, AbortSignal.any([refresh, signal])),
          reach: "loopback",
          expiresAt: Date.now() + sessionMs,
        });
        if (!session.ok) return failure;
        sessionId = session.value.id;
        const url = new URL(session.value.remoteUrl);
        if (
          url.protocol !== "http:" ||
          !["127.0.0.1", "[::1]"].includes(url.hostname) ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        )
          return fail("invalid_proxy_url", "The Git proxy did not return a loopback session URL");
        const git = gitIn(root, signal, url.href);

        failure = fail(
          "fetch_failed",
          "Could not fetch the partition commits through the Git proxy",
          true,
        );
        const refs = await remoteRefs(git, [
          request.targetRef,
          ...request.branches.map((branch) => branch.change.git.ref),
        ]);
        const oldHead = refs.get(request.targetRef);
        if (!(await acquireCommits(git, request, refs)))
          return fail("invalid_integration", "The recorded revisions must name commits");

        failure = fail("merge_failed", "Could not merge the partition commits");
        const base = request.baseSha;
        for (const sha of new Set([
          base,
          ...request.branches.map((branch) => branch.change.git.headSha),
        ])) {
          if (!(await isAncestor(git, base, sha)))
            return fail("wrong_base", "A partition commit does not descend from the recorded base");
          const tree = await git("ls-tree", "-r", "-z", sha);
          if (tree.split("\0").some((entry) => /^(120000|160000) /.test(entry)))
            return fail(
              "unsupported_git_entry",
              "Integration trees cannot contain symlinks or submodules",
            );
        }

        let head = base;
        for (const [index, branch] of request.branches.entries()) {
          const next = branch.change.git.headSha;
          const merge = await mergeTree(git, head, next);
          if (merge.paths)
            return { ok: true, value: { outcome: "conflict", conflictPaths: merge.paths } };
          head = (
            await git(
              "commit-tree",
              merge.tree,
              "-p",
              head,
              "-p",
              next,
              "-m",
              `Factory integration ${request.targetRef} partition ${index + 1}`,
              "-m",
              `Signed-off-by: ${author.name} <${author.email}>`,
            )
          ).trim();
        }
        const change = {
          repo: request.repo,
          ref: request.targetRef,
          baseRef: request.baseRef,
          baseSha: base,
          headSha: head,
        };
        const merged = {
          ok: true as const,
          value: {
            outcome: "merged" as const,
            change: {
              name: request.output,
              type: "git/change",
              hash: gitChangeHash(change),
              git: change,
            },
          },
        };
        if (oldHead === head) return merged;
        if (oldHead && !(await isAncestor(git, oldHead, head)))
          return fail("target_changed", "The integration target contains a different change");

        failure = fail(
          "push_failed",
          "Could not confirm the integration push through the Git proxy",
          true,
        );
        try {
          // The expected old value protects the target even if another delivery writes it
          // after ls-remote. An empty lease only permits creation.
          await git(
            "push",
            "--no-follow-tags",
            `--force-with-lease=${request.targetRef}:${oldHead ?? ""}`,
            "--",
            "integration",
            `${head}:${request.targetRef}`,
          );
        } catch {
          const after = (await remoteRefs(git, [request.targetRef])).get(request.targetRef);
          if (after !== head) return failure;
        }
        return merged;
      } catch {
        // Git and proxy errors can contain the session URL or other credentials.
        return signal.aborted
          ? fail("integration_interrupted", "Git integration was interrupted", true)
          : failure;
      } finally {
        // A named session can be revoked even when the open reply was lost. If revocation
        // cannot be confirmed, the proxy enforces the short session expiry itself.
        const id = sessionId;
        await Promise.allSettled([
          ...(root ? [rm(root, { recursive: true, force: true })] : []),
          ...(id ? [Promise.resolve().then(() => options.proxy.close(id))] : []),
        ]);
      }
    },
  };
}

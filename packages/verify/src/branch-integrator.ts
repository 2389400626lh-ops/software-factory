import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
  /** Private coordinator state. Omit for an ephemeral integration without cache or receipt reuse. */
  cacheDir?: string;
};

const run = promisify(execFile);
const component = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const branchId = /^b[1-9][0-9]*$/;
const integrationMs = 12 * 60_000;
const scratchPrefix = "factory-integrate-";
const cacheName = /^repo-.+\.git$/;
const cacheRunRef = /^refs\/factory-cache\/(?:runs|remote\/refs\/heads\/factory)\/([^/]+)\//;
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
    !branchId.test(stage.id) &&
    stage.branch === undefined &&
    targetRef === `${prefix}${stage.id}` &&
    oid.test(baseSha) &&
    branches.length > 0 &&
    branches.every(({ branch, change }) => {
      const g = change.git;
      return (
        branchId.test(branch) &&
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

function gitCommand(cwd: string, signal: AbortSignal, gitDir?: string, remoteUrl?: string) {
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
    ...(gitDir === undefined ? {} : { GIT_DIR: gitDir }),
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
  return async (args: string[], input?: string) => {
    const result = run(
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
    );
    if (input !== undefined) {
      // Git's exit status handles a failed transaction, including when it closes stdin early.
      result.child.stdin?.on("error", () => {}).end(input);
    }
    return (await result).stdout;
  };
}

function gitIn(cwd: string, signal: AbortSignal, gitDir?: string, remoteUrl?: string) {
  const execute = gitCommand(cwd, signal, gitDir, remoteUrl);
  return (...args: string[]) => execute(args);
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

const absent = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type IsRunFinished = (runId: string) => boolean | Promise<boolean>;

async function removeCacheLocks(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await removeCacheLocks(path);
    else if (entry.isFile() && entry.name.endsWith(".lock")) await rm(path, { force: true });
  }
}

async function pruneCacheRefs(repo: string, isRunFinished: IsRunFinished): Promise<void> {
  const git = gitCommand(repo, AbortSignal.timeout(integrationMs), repo);
  const refs = await git(["for-each-ref", "--format=%(refname)", "refs/factory-cache/"]);
  const finished = new Map<string, boolean>();
  const deletes = [];
  for (const ref of refs.split("\n")) {
    // Old SHA-only pins carry no run id. Keep them for retries from older coordinators.
    const runId = cacheRunRef.exec(ref)?.[1];
    if (!runId) continue;
    if (!finished.has(runId)) finished.set(runId, await isRunFinished(runId));
    if (finished.get(runId)) deletes.push(`delete ${ref}\n`);
  }
  if (deletes.length > 0) await git(["update-ref", "--no-deref", "--stdin"], deletes.join(""));
}

/** Call before integrations start, with exclusive ownership of the coordinator state. */
export async function sweepGitIntegrationScratch(
  cacheDir: string,
  isRunFinished?: IsRunFinished,
): Promise<void> {
  const entries = await readdir(cacheDir, { withFileTypes: true }).catch((error: unknown) => {
    if (absent(error)) return [];
    throw error;
  });
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async ({ name }) => {
        const path = resolve(cacheDir, name);
        if (name.startsWith(scratchPrefix)) await rm(path, { recursive: true, force: true });
        else if (cacheName.test(name)) {
          await removeCacheLocks(path);
          if (isRunFinished) await pruneCacheRefs(path, isRunFinished);
        }
      }),
  );
}

// One coordinator owns the state directory. Serialize a repository's operations within it so
// fetches and publication receipts can share the bare cache across integrator instances.
const cacheUsers = new Map<string, Promise<void>>();

async function reserveCache(path: string): Promise<() => void> {
  const previous = cacheUsers.get(path);
  const { promise, resolve: release } = Promise.withResolvers<void>();
  cacheUsers.set(path, promise);
  await previous;
  return () => {
    if (cacheUsers.get(path) === promise) cacheUsers.delete(path);
    release();
  };
}

async function prepareCache(root: string, gitDir: string, format: string, signal: AbortSignal) {
  try {
    await readdir(gitDir);
  } catch (error) {
    if (!absent(error)) throw error;
    const staging = join(root, "repository.git");
    await mkdir(staging, { mode: 0o700 });
    await gitIn(root, signal)(
      "init",
      "--bare",
      "--template=",
      `--object-format=${format}`,
      staging,
    );
    if (gitDir !== staging) await rename(staging, gitDir);
  }
}

async function acquireCommits(
  git: Git,
  runId: string,
  ids: Set<string>,
  refs: Map<string, string>,
) {
  const missing = new Set<string>();
  for (const sha of ids) {
    if ((await git("cat-file", "-t", sha).catch(() => "")).trim() !== "commit") missing.add(sha);
  }
  // Fetch advertised tips by name, then ask for any exact SHA still missing.
  const pin = (sha: string) => `refs/factory-cache/runs/${runId}/commits/${sha}`;
  const advertised = [...refs].filter(([, sha]) => missing.has(sha));
  const fetch = (specs: string[]) =>
    git(
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "--",
      "integration",
      ...specs,
    );
  if (advertised.length > 0) {
    await fetch([
      ...new Map(
        advertised.map(([ref, sha]) => [sha, `+${ref}:refs/factory-cache/remote/${ref}`]),
      ).values(),
    ]);
  }
  const exact = [];
  for (const sha of missing) {
    if ((await git("cat-file", "-t", sha).catch(() => "")).trim() !== "commit") exact.push(sha);
  }
  if (exact.length > 0) await fetch(exact.map((sha) => `${sha}:${pin(sha)}`));
  // Pin even the commits already in the cache, which may be reachable only from another run.
  for (const sha of ids) {
    if (missing.has(sha) && (await git("cat-file", "-t", sha)).trim() !== "commit") return false;
    await git("update-ref", pin(sha), sha);
  }
  return true;
}

type Receipt = { inputs: string; head: string; status: "pending" | "published" | "superseded" };
type Publications = { pending?: string; byId: Record<string, Receipt> };

async function readPublications(path: string): Promise<Publications> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Publications;
  } catch (error) {
    if (absent(error)) return { byId: {} };
    throw error;
  }
}

async function writePublications(path: string, root: string, publications: Publications) {
  // Stage the replacement on the same filesystem. After a crash we see the old or new journal.
  const staged = join(root, "publications.json");
  await writeFile(staged, JSON.stringify(publications), { mode: 0o600 });
  await rename(staged, path);
}

function recordPublication(publications: Publications, id: string, receipt: Receipt) {
  const previous = publications.pending;
  const pending = previous === undefined ? undefined : publications.byId[previous];
  if (pending && previous !== id) pending.status = "superseded";
  publications.byId[id] = receipt;
  if (receipt.status === "pending") publications.pending = id;
  else delete publications.pending;
}

function integrationResult(request: IntegrationRequest, head: string) {
  const git = {
    repo: request.repo,
    ref: request.targetRef,
    baseRef: request.baseRef,
    baseSha: request.baseSha,
    headSha: head,
  };
  return {
    ok: true as const,
    value: {
      outcome: "merged" as const,
      change: { name: request.output, type: "git/change" as const, hash: gitChangeHash(git), git },
    },
  };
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

/**
 * Merge accepted partitions in a bare repository. With a cache directory, an integration id
 * that already published returns its recorded result without another push. A new id can replace
 * a recorded publication under a lease on its exact remote head. A divergent pre-cache ref stays
 * protected until a replay of its original inputs reproduces and records the existing head.
 */
export function createGitBranchIntegrator(options: GitBranchIntegratorOptions): BranchIntegrator {
  return {
    async integrate(request, stop) {
      let signal = stop;
      let root: string | undefined;
      let sessionId: string | undefined;
      let releaseCache: (() => void) | undefined;
      let failure = fail("clone_failed", "Could not prepare the scratch Git repository", true);
      try {
        if (!validRequest(request))
          return fail("invalid_integration", "Partition commits or integration refs are invalid");
        signal.throwIfAborted();
        const upstream = options.cloneUrl(request.repo);
        const format = request.baseSha.length === 64 ? "sha256" : "sha1";
        const stateDir = options.cacheDir ? resolve(options.cacheDir) : undefined;
        const cache = stateDir
          ? join(stateDir, `repo-${digest([request.repo, upstream, format])}.git`)
          : undefined;
        if (cache) releaseCache = await reserveCache(cache);
        signal = AbortSignal.any([stop, AbortSignal.timeout(integrationMs)]);
        signal.throwIfAborted();
        if (stateDir) await mkdir(stateDir, { recursive: true, mode: 0o700 });
        root = await mkdtemp(join(stateDir ?? tmpdir(), scratchPrefix));
        const local = gitIn(root, signal);
        try {
          await local("check-ref-format", request.targetRef);
        } catch (error) {
          if (hasExit(error, 1))
            return fail("invalid_integration", "The integration target is not a valid Git ref");
          throw error;
        }
        const gitDir = cache ?? join(root, "repository.git");
        await prepareCache(root, gitDir, format, signal);
        const journal = join(gitDir, `integration-${digest(request.targetRef)}.json`);
        const publications = await readPublications(journal);
        const id = digest(request.integrationId);
        const inputs = digest([
          request.stage.attempt,
          request.stage.iteration,
          request.baseRef,
          request.baseSha,
          request.output,
          request.branches.map(({ branch, partition, change }) => [branch, partition, change.hash]),
        ]);
        const receipt = publications.byId[id];
        if (receipt && receipt.inputs !== inputs)
          return fail("invalid_integration", "The integration id was reused with different inputs");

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
          upstream,
          pushRefs: [request.targetRef],
          credential: (refresh) =>
            options.gitCredential(request.repo, AbortSignal.any([refresh, signal])),
          reach: "loopback",
          // The integration timer already started before preparing the repository.
          expiresAt: Date.now() + integrationMs,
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
        const git = gitIn(root, signal, gitDir, url.href);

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
        failure = fail("state_failed", "Could not save the integration state", true);
        // Write the intended head before pushing. A restart can confirm a lost push response
        // against the remote ref, including when a different integration id arrives next.
        let ownedHead = false;
        let reconciled = false;
        for (const [receiptId, receipt] of Object.entries(publications.byId)) {
          if (receipt.head !== oldHead) continue;
          ownedHead = true;
          if (receipt.status !== "published") {
            receipt.status = "published";
            if (publications.pending === receiptId) delete publications.pending;
            reconciled = true;
          }
        }
        if (reconciled) await writePublications(journal, root, publications);
        const recorded = publications.byId[id];
        if (recorded?.status === "published") return integrationResult(request, recorded.head);
        if (recorded?.status === "superseded")
          return fail("integration_superseded", "A newer integration replaced this request");

        failure = fail(
          "fetch_failed",
          "Could not fetch the partition commits through the Git proxy",
          true,
        );
        const heads = new Set(request.branches.map((branch) => branch.change.git.headSha));
        const base = request.baseSha;
        const ids = new Set([base, ...heads]);
        if (oldHead) ids.add(oldHead);
        if (!(await acquireCommits(git, request.runId, ids, refs)))
          return fail("invalid_integration", "The recorded revisions must name commits");

        failure = fail("merge_failed", "Could not merge the partition commits");
        // Git merges blobs and gitlinks directly in the bare repository. The verification
        // gates own checkout of the resulting tree.
        for (const sha of heads) {
          if (!(await isAncestor(git, base, sha)))
            return fail("wrong_base", "A partition commit does not descend from the recorded base");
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
        // Only a previous publication recorded by this coordinator may be replaced with
        // unrelated history. The push also leases the exact current remote head observed above.
        if (oldHead && oldHead !== head && !ownedHead && !(await isAncestor(git, oldHead, head)))
          return fail("target_changed", "The integration target contains a different change");

        failure = fail("state_failed", "Could not save the integration state", true);
        recordPublication(publications, id, {
          inputs,
          head,
          status: oldHead === head ? "published" : "pending",
        });
        await writePublications(journal, root, publications);
        if (oldHead === head) return integrationResult(request, head);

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
        failure = fail("state_failed", "Could not save the integration state", true);
        recordPublication(publications, id, { inputs, head, status: "published" });
        await writePublications(journal, root, publications);
        return integrationResult(request, head);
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
        releaseCache?.();
      }
    },
  };
}

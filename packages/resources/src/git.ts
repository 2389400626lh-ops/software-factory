/**
 * Reads files from one pinned git commit with the host's `git`, without checking anything out or
 * running anything from the repository. A local repository (an absolute path) is read in place;
 * a URL is fetched into a temporary bare repository, that one commit only. Symlinks and
 * submodules are refused: resources hold plain files.
 *
 * The environment is fixed: no system or global git config, no prompts, no replace refs, no lazy
 * fetches. So a local read never reaches the network.
 *
 * Reads are bounded before they happen: each blob's size comes from the tree listing, and a read
 * that would cross a directory's limits or the caller's shared `ReadBudget` stops there, without
 * reading that blob or any after it.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { MAX_BYTES, MAX_FILES } from "./rules.ts";
import { err, ok, type ResourceFile, type Result } from "./types.ts";

export type GitReaderOptions = {
  /** Default: `git` on PATH. */
  git?: string;
  /** Allow `file:` URLs. Tests only: a local catalog is read by its absolute path. */
  allowFileUrls?: boolean;
  timeoutMs?: number;
};

/**
 * What several reads may still load in all: files and bytes. Each read takes from it as blobs
 * load, and a read that would take more than is left fails `resource_invalid` before loading.
 */
export type ReadBudget = { files: number; bytes: number };

export type GitTree = {
  readonly commit: string;
  /**
   * Every plain file under `directory`, by path relative to it. Empty when there is none. At
   * most `MAX_FILES` files and `MAX_BYTES` bytes, and no more than `budget` has left.
   */
  files(
    directory: string,
    signal: AbortSignal,
    budget?: ReadBudget,
  ): Promise<Result<ResourceFile[]>>;
  /**
   * One file by its path from the root, or undefined when the commit has none there. At most
   * `MAX_BYTES`, and no more than `budget` has left.
   */
  file(
    path: string,
    signal: AbortSignal,
    budget?: ReadBudget,
  ): Promise<Result<Uint8Array | undefined>>;
  /** Whether the commit has anything (a file or a directory) at `path`. */
  has(path: string, signal: AbortSignal): Promise<Result<boolean>>;
  close(): Promise<void>;
};

/** One `ls-tree -l` entry: `<mode> <type> <object> <size>\t<path>`. */
function treeEntry(entry: string) {
  const tab = entry.indexOf("\t");
  const [mode = "", type = "", object = "", size = ""] = entry.slice(0, tab).split(/ +/);
  return { mode, type, object, size: Number(size), path: entry.slice(tab + 1) };
}

/** Takes one blob of `size` bytes from `budget`, or says why it can't. */
function take(budget: ReadBudget | undefined, size: number, what: string): string | undefined {
  if (!budget) return undefined;
  if (budget.files < 1 || budget.bytes < size) {
    return `reading ${what} would cross the read budget`;
  }
  budget.files -= 1;
  budget.bytes -= size;
  return undefined;
}

const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

type Run = (
  cwd: string,
  args: string[],
  signal: AbortSignal,
) => Promise<{ code: number; stdout: Buffer; stderr: string }>;

function runner(options: GitReaderOptions): Run {
  const gitBin = options.git ?? "git";
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
  };
  return (cwd, args, signal) =>
    new Promise((resolve) => {
      execFile(
        gitBin,
        args,
        {
          cwd,
          env,
          signal,
          encoding: "buffer",
          maxBuffer: MAX_BYTES * 2,
          timeout: options.timeoutMs ?? 120_000,
          killSignal: "SIGKILL",
        },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
          resolve({ code, stdout, stderr: stderr.toString("utf8") });
        },
      );
    });
}

/**
 * Opens `repository` at `commit`. Errors: `resource_unavailable` (the URL couldn't be fetched),
 * `resource_not_found` (a local repository without that commit), `resource_invalid` (a URL that
 * isn't https, a commit that isn't a full id).
 */
export async function openGitTree(
  repository: string,
  commit: string,
  options: GitReaderOptions,
  signal: AbortSignal,
): Promise<Result<GitTree>> {
  if (!COMMIT.test(commit)) return err("resource_invalid", `${commit} isn't a full commit id`);
  const run = runner(options);
  let dir: string;
  let temporary = false;
  if (isAbsolute(repository)) {
    dir = repository;
    const found = await run(dir, ["cat-file", "-e", `${commit}^{commit}`], signal);
    if (found.code !== 0) {
      return signal.aborted
        ? err("resource_unavailable", "aborted")
        : err("resource_not_found", `${repository} has no commit ${commit}`);
    }
  } else {
    const scheme = repository.startsWith("https://")
      ? "https"
      : repository.startsWith("file://") && options.allowFileUrls
        ? "file"
        : undefined;
    if (!scheme) return err("resource_invalid", "only https repositories are fetched");
    dir = await mkdtemp(join(tmpdir(), "agentrail-resources-"));
    temporary = true;
    const format = commit.length === 64 ? "sha256" : "sha1";
    const init = await run(
      dir,
      ["init", "-q", "--bare", "--template=", `--object-format=${format}`, "."],
      signal,
    );
    const fetched =
      init.code === 0
        ? await run(
            dir,
            [
              "-c",
              "protocol.allow=never",
              "-c",
              `protocol.${scheme}.allow=always`,
              "-c",
              "http.followRedirects=false",
              "fetch",
              "-q",
              "--depth=1",
              "--no-tags",
              repository,
              commit,
            ],
            signal,
          )
        : init;
    if (fetched.code !== 0) {
      await rm(dir, { recursive: true, force: true });
      return err(
        "resource_unavailable",
        init.code !== 0 ? "git init failed" : `can't fetch ${commit}`,
      );
    }
  }

  async function blob(object: string, size: number, path: string, sig: AbortSignal) {
    const read = await run(dir, ["cat-file", "blob", object], sig);
    if (read.code !== 0) return err("resource_unavailable", `can't read ${path}`);
    if (read.stdout.byteLength !== size) {
      return err("resource_invalid", `${path} isn't the size its tree lists`);
    }
    return ok(new Uint8Array(read.stdout));
  }

  const tree: GitTree = {
    commit,
    async files(directory, sig, budget) {
      const prefix = directory.replace(/^\/+|\/+$/g, "");
      const listed = await run(
        dir,
        ["ls-tree", "-r", "-z", "-l", "--full-tree", commit, "--", `${prefix}/`],
        sig,
      );
      if (listed.code !== 0) return err("resource_invalid", `can't list ${prefix}`);
      const entries = listed.stdout
        .toString("utf8")
        .split("\0")
        .filter(Boolean)
        .map(treeEntry)
        .map((e) => ({ ...e, path: e.path.slice(prefix.length + 1) }));
      // Check the whole listing first: nothing is read from a directory that breaks a rule.
      let total = 0;
      for (const { mode, type, size, path } of entries) {
        if (type !== "blob" || mode === "120000") {
          return err(
            "resource_invalid",
            `${path} is a ${mode === "120000" ? "symlink" : type}; resources hold plain files only`,
          );
        }
        if (!Number.isSafeInteger(size) || size < 0) {
          return err("resource_invalid", `can't size ${path}`);
        }
        total += size;
      }
      if (entries.length > MAX_FILES || total > MAX_BYTES) {
        return err(
          "resource_invalid",
          `${prefix} is larger than ${MAX_FILES} files or ${MAX_BYTES} bytes`,
        );
      }
      const files: ResourceFile[] = [];
      for (const { mode, object, size, path } of entries) {
        const over = take(budget, size, `${prefix}/${path}`);
        if (over) return err("resource_invalid", over);
        const content = await blob(object, size, path, sig);
        if (!content.ok) return content;
        files.push({
          path,
          content: content.value,
          ...(mode === "100755" ? { executable: true } : {}),
        });
      }
      return ok(files);
    },
    async file(path, sig, budget) {
      const listed = await run(
        dir,
        ["ls-tree", "-z", "-l", "--full-tree", commit, "--", path],
        sig,
      );
      if (listed.code !== 0) return err("resource_invalid", `can't list ${path}`);
      const raw = listed.stdout.toString("utf8").split("\0").filter(Boolean)[0];
      if (raw === undefined) return ok(undefined);
      const { mode, type, object, size } = treeEntry(raw);
      if (type !== "blob" || mode === "120000") {
        return err("resource_invalid", `${path} isn't a plain file`);
      }
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_BYTES) {
        return err("resource_invalid", `${path} is larger than ${MAX_BYTES} bytes`);
      }
      const over = take(budget, size, path);
      if (over) return err("resource_invalid", over);
      return blob(object, size, path, sig);
    },
    async has(path, sig) {
      const listed = await run(dir, ["ls-tree", "-z", "--full-tree", commit, "--", path], sig);
      if (listed.code !== 0) return err("resource_invalid", `can't list ${path}`);
      return ok(listed.stdout.byteLength > 0);
    },
    async close() {
      if (temporary) await rm(dir, { recursive: true, force: true });
    },
  };
  return ok(tree);
}

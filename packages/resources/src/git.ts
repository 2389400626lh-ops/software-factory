/**
 * Reads files from one pinned git commit with the host's `git`, without checking anything out or
 * running anything from the repository. A local repository (an absolute path) is read in place;
 * a URL is fetched into a temporary bare repository, that one commit only. Symlinks and
 * submodules are refused: resources hold plain files.
 *
 * The environment is fixed: no system or global git config, no prompts, no replace refs, no lazy
 * fetches. So a local read never reaches the network.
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

export type GitTree = {
  readonly commit: string;
  /** Every plain file under `directory`, by path relative to it. Empty when there is none. */
  files(directory: string, signal: AbortSignal): Promise<Result<ResourceFile[]>>;
  /** One file by its path from the root, or undefined when the commit has none there. */
  file(path: string, signal: AbortSignal): Promise<Result<Uint8Array | undefined>>;
  close(): Promise<void>;
};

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

  const tree: GitTree = {
    commit,
    async files(directory, sig) {
      const prefix = directory.replace(/^\/+|\/+$/g, "");
      const listed = await run(
        dir,
        ["ls-tree", "-r", "-z", "--full-tree", commit, "--", `${prefix}/`],
        sig,
      );
      if (listed.code !== 0) return err("resource_invalid", `can't list ${prefix}`);
      const files: ResourceFile[] = [];
      for (const entry of listed.stdout.toString("utf8").split("\0").filter(Boolean)) {
        const tab = entry.indexOf("\t");
        const [mode, type, object] = entry.slice(0, tab).split(" ") as [string, string, string];
        const path = entry.slice(tab + 1).slice(prefix.length + 1);
        if (type !== "blob" || mode === "120000") {
          return err(
            "resource_invalid",
            `${path} is a ${mode === "120000" ? "symlink" : type}; resources hold plain files only`,
          );
        }
        if (files.length >= MAX_FILES) {
          return err("resource_invalid", `${prefix} has more than ${MAX_FILES} files`);
        }
        const blob = await run(dir, ["cat-file", "blob", object], sig);
        if (blob.code !== 0) return err("resource_unavailable", `can't read ${path}`);
        files.push({
          path,
          content: new Uint8Array(blob.stdout),
          ...(mode === "100755" ? { executable: true } : {}),
        });
      }
      return ok(files);
    },
    async file(path, sig) {
      const listed = await run(dir, ["ls-tree", "-z", "--full-tree", commit, "--", path], sig);
      if (listed.code !== 0) return err("resource_invalid", `can't list ${path}`);
      const entry = listed.stdout.toString("utf8").split("\0").filter(Boolean)[0];
      if (entry === undefined) return ok(undefined);
      const [mode, type, object] = entry.slice(0, entry.indexOf("\t")).split(" ") as [
        string,
        string,
        string,
      ];
      if (type !== "blob" || mode === "120000") {
        return err("resource_invalid", `${path} isn't a plain file`);
      }
      const blob = await run(dir, ["cat-file", "blob", object], sig);
      if (blob.code !== 0) return err("resource_unavailable", `can't read ${path}`);
      return ok(new Uint8Array(blob.stdout));
    },
    async close() {
      if (temporary) await rm(dir, { recursive: true, force: true });
    },
  };
  return ok(tree);
}

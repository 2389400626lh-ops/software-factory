import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { Change } from "@agentrail/gates";
import { dockerProcessOwner, isDeadDockerOwner } from "@agentrail/sandbox/docker";

export type Revision = "base" | "head";
export type GitAuth = (
  url: URL,
  signal: AbortSignal,
) => Promise<{ authorization: string } | undefined>;

export class VerifierError extends Error {}

const exec = promisify(execFile);

function loopback(url: URL) {
  return url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
}

async function repository(url: string, allowLoopbackHttp: boolean): Promise<string | URL> {
  if (/^https?:\/\//i.test(url)) {
    const remote = new URL(url);
    if (remote.protocol !== "https:" && !(allowLoopbackHttp && loopback(remote))) {
      throw new VerifierError("The verifier accepts local paths and HTTPS clone URLs");
    }
    if (remote.username || remote.password || remote.search || remote.hash) {
      throw new VerifierError(
        "Use a clean HTTPS clone URL and supply Git authentication separately",
      );
    }
    return remote;
  }
  if (url.includes("://") || url.includes("::")) {
    throw new VerifierError("The verifier accepts local paths and HTTPS clone URLs");
  }
  return realpath(url);
}

export async function stageCheckouts(
  change: Change,
  signal: AbortSignal,
  auth?: GitAuth,
  namePrefix = "agentrail-verifier",
  // An opt-in for exercising Git's authenticated transport against a loopback fixture.
  allowLoopbackHttp = false,
) {
  for (const { sha } of [change.base, change.head]) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) {
      throw new VerifierError("Verifier revisions must be full Git object IDs");
    }
  }
  if (change.base.sha.length !== change.head.sha.length) {
    throw new VerifierError("Base and head must use the same Git object format");
  }
  const prefix = `${namePrefix}-checkouts-`;
  const temp = tmpdir();
  await Promise.all(
    (await readdir(temp, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
      .map(async ({ name }) => {
        const owner = name.slice(prefix.length).split("_")[0] ?? "";
        if (isDeadDockerOwner(owner)) await rm(join(temp, name), { recursive: true, force: true });
      }),
  );
  const root = await mkdtemp(join(temp, `${prefix}${dockerProcessOwner}_`));
  const dispose = () => rm(root, { recursive: true, force: true });
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PROTOCOL_FROM_USER: "0",
  };
  const git = (args: string[], config: NodeJS.ProcessEnv = env, input?: Uint8Array) => {
    const result = exec("git", args, {
      cwd: root,
      env: config,
      signal,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
      encoding: "buffer",
    });
    if (input !== undefined) {
      result.child.stdin?.on("error", () => {});
      result.child.stdin?.end(input);
    }
    return result;
  };

  try {
    const source = await repository(change.repo.url, allowLoopbackHttp);
    const format = change.base.sha.length === 64 ? "sha256" : "sha1";
    await git(["init", "--bare", "--template=", `--object-format=${format}`, "."]);
    const credential =
      typeof source === "string" ? undefined : await auth?.(new URL(source), signal);
    if (credential && !/^[ -~]+$/.test(credential.authorization)) {
      throw new VerifierError("Invalid Git Authorization header");
    }
    const config = credential
      ? {
          ...env,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.extraHeader",
          GIT_CONFIG_VALUE_0: `Authorization: ${credential.authorization}`,
        }
      : env;
    const protocol = typeof source === "string" ? "file" : source.protocol.slice(0, -1);
    await git(
      [
        "-c",
        "protocol.allow=never",
        "-c",
        `protocol.${protocol}.allow=always`,
        "-c",
        "http.followRedirects=false",
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--depth=1",
        "--",
        source.toString(),
        change.base.sha,
        change.head.sha,
      ],
      config,
    );
    // Preserve every tracked file and blob byte, regardless of release export attributes.
    await mkdir(join(root, "info"), { recursive: true });
    await writeFile(join(root, "info", "attributes"), "* -export-ignore -export-subst\n");
    const omitted = { base: 0, head: 0 };
    let baseControls: string | undefined;
    for (const rev of ["base", "head"] as const) {
      const sha = change[rev].sha;
      const { stdout } = await git(["cat-file", "-t", sha]);
      if (stdout.toString().trim() !== "commit")
        throw new VerifierError("Verifier revisions must be commits");

      // The temporary index lets Git write an archive tree without checking out or following links.
      await git(["read-tree", sha]);
      const excluded: Uint8Array[] = [];
      const removed = Buffer.from(`0 ${"0".repeat(sha.length)}\t`);
      const separator = Buffer.from([0]);
      const { stdout: tree } = await git(["ls-tree", "-r", "-z", sha]);
      for (let start = 0; start < tree.length; ) {
        const end = tree.indexOf(0, start);
        const tab = tree.indexOf(9, start);
        if (end < 0 || tab < 0 || tab > end) throw new VerifierError("Malformed Git tree entry");
        const [mode, , oid] = tree.toString("ascii", start, tab).split(" ");
        const rawPath = tree.subarray(tab + 1, end);
        const path = rawPath.toString();
        start = end + 1;
        const factory = path.split("/")[0]?.toLowerCase() === ".factory";
        if (rev === "head" && factory) {
          excluded.push(removed, rawPath, separator);
          continue;
        }
        if (mode !== "120000" || !oid) continue;
        const target = (await git(["cat-file", "blob", oid])).stdout.toString();
        // Disallow parent traversals, whose destination can depend on other symlinks.
        if (
          (factory && !path.includes("/")) ||
          isAbsolute(target) ||
          target.split("/").includes("..")
        ) {
          excluded.push(removed, rawPath, separator);
          omitted[rev]++;
          if (rev === "base" && factory && path.includes("/")) omitted.head++;
        }
      }
      if (excluded.length) {
        await git(["update-index", "-z", "--index-info"], env, Buffer.concat(excluded));
      }
      if (rev === "head" && baseControls) {
        await git(["read-tree", "--prefix=.factory/", baseControls], {
          ...env,
          GIT_WORK_TREE: root,
        });
      }
      const archiveTree = (await git(["write-tree"])).stdout.toString().trim();
      if (rev === "base") {
        const { stdout } = await git(["ls-tree", "-d", archiveTree, "--", ".factory"]);
        baseControls = stdout.toString().split(/\s+/)[2];
      }
      await git(["archive", "--format=tar", `--output=${rev}.tar`, archiveTree]);
    }
    return { archive: (rev: Revision) => join(root, `${rev}.tar`), omitted, dispose };
  } catch {
    await dispose();
    signal.throwIfAborted();
    // Git errors can contain Authorization headers or credential helper output.
    throw new VerifierError("Could not stage the exact base and head commits");
  }
}

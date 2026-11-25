import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Change } from "@agentrail/gates";

export type Revision = "base" | "head";
export type GitAuth = (
  url: URL,
  signal: AbortSignal,
) => Promise<{ authorization: string } | undefined>;

export class VerifierError extends Error {}

const exec = promisify(execFile);

async function repository(url: string): Promise<string | URL> {
  if (/^https:\/\//i.test(url)) {
    const https = new URL(url);
    if (https.username || https.password || https.search || https.hash) {
      throw new VerifierError(
        "Use a clean HTTPS clone URL and supply Git authentication separately",
      );
    }
    return https;
  }
  if (url.includes("://") || url.includes("::")) {
    throw new VerifierError("The verifier accepts local paths and HTTPS clone URLs");
  }
  return realpath(url);
}

export async function stageCheckouts(change: Change, signal: AbortSignal, auth?: GitAuth) {
  for (const { sha } of [change.base, change.head]) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) {
      throw new VerifierError("Verifier revisions must be full Git object IDs");
    }
  }
  if (change.base.sha.length !== change.head.sha.length) {
    throw new VerifierError("Base and head must use the same Git object format");
  }
  const root = await mkdtemp(join(tmpdir(), "agentrail-verifier-checkouts-"));
  const dispose = () => rm(root, { recursive: true, force: true });
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PROTOCOL_FROM_USER: "0",
  };
  const git = (args: string[], config = env) =>
    exec("git", args, { cwd: root, env: config, signal, killSignal: "SIGKILL" });

  try {
    const source = await repository(change.repo.url);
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
    await git(
      [
        "-c",
        "protocol.allow=never",
        "-c",
        `protocol.${typeof source === "string" ? "file" : "https"}.allow=always`,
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
    for (const rev of ["base", "head"] as const) {
      const sha = change[rev].sha;
      const { stdout } = await git(["cat-file", "-t", sha]);
      if (stdout.trim() !== "commit") throw new VerifierError("Verifier revisions must be commits");
      await git(["archive", "--format=tar", `--output=${rev}.tar`, sha]);
    }
    return { archive: (rev: Revision) => join(root, `${rev}.tar`), dispose };
  } catch {
    await dispose();
    signal.throwIfAborted();
    // Git errors can contain Authorization headers or credential helper output.
    throw new VerifierError("Could not stage the exact base and head commits");
  }
}

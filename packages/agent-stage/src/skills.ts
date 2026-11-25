/**
 * Text skills from a git catalog (architecture plan §5.7): each agent skill is
 * `<https repository URL>#<directory>@<full commit>`. Skills are fetched
 * outside the sandbox, before it starts, and rendered into the run's own
 * harness config directory (never the developer's).
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ErrorInfo } from "@agentrail/contracts";
import type { Sandbox } from "@agentrail/sandbox";
import type { Result } from "@agentrail/workflow";
import { fail, messageOf, ok, type Step } from "./errors.ts";

export type SkillRef = {
  /** The ref as the agent wrote it. */
  ref: string;
  url: string;
  /** The skill's directory inside the repository, without leading or trailing slashes. */
  directory: string;
  commit: string;
  /** The directory's last segment: where the skill is rendered. */
  name: string;
};

/** A file of a skill, relative to the skill's directory. */
export type SkillFile = { path: string; content: Uint8Array };

export interface SkillFetcher {
  /** The files under the skill's directory at its commit. Errors: `skill_fetch_failed`, `skill_invalid`. */
  fetch(skill: SkillRef, signal: AbortSignal): Promise<Result<SkillFile[], ErrorInfo>>;
}

export type FetchedSkill = { skill: SkillRef; files: SkillFile[] };

const REF = /^(https:\/\/\S+)#([^@\s]+)@([a-f0-9]{40}|[a-f0-9]{64})$/;
export const MAX_SKILL_FILES = 200;
export const MAX_SKILL_BYTES = 4 * 1024 * 1024;

export function parseSkillRef(ref: string): Step<SkillRef> {
  const match = REF.exec(ref);
  if (!match) {
    return fail(
      "skill_invalid",
      `skill ${ref} is not '<https URL>#<directory>@<full commit>'`,
      false,
    );
  }
  const [, url, rawDir, commit] = match as unknown as [string, string, string, string];
  const directory = rawDir.replace(/^\/+|\/+$/g, "");
  const segments = directory.split("/");
  if (!directory || segments.some((s) => s === "" || s === "." || s === "..")) {
    return fail("skill_invalid", `skill ${ref} has an invalid directory`, false);
  }
  const name = segments[segments.length - 1] as string;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
    return fail("skill_invalid", `skill ${ref}: ${name} can't be a skill directory name`, false);
  }
  return ok({ ref, url, directory, commit, name });
}

/** A path inside a skill: relative, normalized, never escaping it. */
function safeRelative(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\0") || path.includes("\\")) return false;
  return path.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

export async function fetchSkills(
  refs: readonly string[],
  fetcher: SkillFetcher,
  signal: AbortSignal,
): Promise<Step<FetchedSkill[]>> {
  const parsed: SkillRef[] = [];
  const names = new Set<string>();
  for (const ref of refs) {
    const one = parseSkillRef(ref);
    if (!one.ok) return one;
    if (names.has(one.value.name)) {
      return fail(
        "skill_invalid",
        `two skills are named ${one.value.name}; rename one directory`,
        false,
      );
    }
    names.add(one.value.name);
    parsed.push(one.value);
  }
  const out: FetchedSkill[] = [];
  for (const skill of parsed) {
    const { ref } = skill;
    let fetched: Result<SkillFile[], ErrorInfo>;
    try {
      fetched = await fetcher.fetch(skill, signal);
    } catch (error) {
      return fail("skill_fetch_failed", `skill ${ref}: ${messageOf(error)}`, true);
    }
    if (!fetched.ok) {
      return fail(
        fetched.error.code,
        `skill ${ref}: ${fetched.error.message}`,
        fetched.error.code !== "skill_invalid",
      );
    }
    const files = fetched.value;
    const total = files.reduce((n, f) => n + f.content.byteLength, 0);
    if (files.length > MAX_SKILL_FILES || total > MAX_SKILL_BYTES) {
      return fail(
        "skill_invalid",
        `skill ${ref} is larger than ${MAX_SKILL_FILES} files or ${MAX_SKILL_BYTES} bytes`,
        false,
      );
    }
    const bad = files.find((f) => !safeRelative(f.path));
    if (bad)
      return fail(
        "skill_invalid",
        `skill ${ref} has an unsafe path ${JSON.stringify(bad.path)}`,
        false,
      );
    if (!files.some((f) => f.path === "SKILL.md")) {
      return fail("skill_invalid", `skill ${ref} has no SKILL.md`, false);
    }
    out.push({ skill, files });
  }
  return ok(out);
}

/** Writes each skill to `<skillsDir>/<name>/` in the sandbox. `skillsDir` is workspace-relative. */
export async function renderSkills(
  sandbox: Sandbox,
  skillsDir: string,
  skills: readonly FetchedSkill[],
): Promise<void> {
  for (const { skill, files } of skills) {
    for (const file of files) {
      await sandbox.files.write(`${skillsDir}/${skill.name}/${file.path}`, file.content);
    }
  }
}

// ─── A fetcher over the host's git ────────────────────────────────────────────────────────────

export type GitSkillFetcherOptions = {
  /** Default: `git` on PATH. */
  git?: string;
  /** Rewrites a skill's URL before fetching, for mirrors and tests. */
  rewriteUrl?: (url: string) => string;
  /** Allow `file:` URLs after rewriting. Tests only. */
  allowFileUrls?: boolean;
  timeoutMs?: number;
};

/**
 * Fetches a skill with the host's `git`: a bare repository in a temporary
 * directory, the one pinned commit, and the blobs under the directory read
 * with `cat-file`. Nothing from the repository is checked out or run, and
 * symlinks and submodules in the skill are refused.
 */
export function createGitSkillFetcher(options: GitSkillFetcherOptions = {}): SkillFetcher {
  const gitBin = options.git ?? "git";
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PROTOCOL_FROM_USER: "0",
  };
  const run = (cwd: string, args: string[], signal: AbortSignal) =>
    new Promise<{ code: number; stdout: Buffer; stderr: string }>((resolve) => {
      execFile(
        gitBin,
        args,
        {
          cwd,
          env,
          signal,
          encoding: "buffer",
          maxBuffer: MAX_SKILL_BYTES * 2,
          timeout: options.timeoutMs ?? 120_000,
          killSignal: "SIGKILL",
        },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
          resolve({ code, stdout, stderr: stderr.toString("utf8") });
        },
      );
    });
  return {
    async fetch(skill, signal) {
      const url = options.rewriteUrl ? options.rewriteUrl(skill.url) : skill.url;
      const scheme = url.startsWith("https://")
        ? "https"
        : url.startsWith("file://") && options.allowFileUrls
          ? "file"
          : undefined;
      if (!scheme) {
        return {
          ok: false,
          error: { code: "skill_invalid", message: "only https skill URLs are fetched" },
        };
      }
      const dir = await mkdtemp(join(tmpdir(), "agentrail-skill-"));
      try {
        const protocol = [
          "-c",
          "protocol.allow=never",
          "-c",
          `protocol.${scheme}.allow=always`,
          "-c",
          "http.followRedirects=false",
        ];
        const format = skill.commit.length === 64 ? "sha256" : "sha1";
        const init = await run(
          dir,
          ["init", "-q", "--bare", "--template=", `--object-format=${format}`, "."],
          signal,
        );
        if (init.code !== 0)
          return { ok: false, error: { code: "skill_fetch_failed", message: "git init failed" } };
        const fetched = await run(
          dir,
          [...protocol, "fetch", "-q", "--depth=1", "--no-tags", url, skill.commit],
          signal,
        );
        if (fetched.code !== 0) {
          return {
            ok: false,
            error: { code: "skill_fetch_failed", message: `can't fetch ${skill.commit}` },
          };
        }
        const listed = await run(
          dir,
          ["ls-tree", "-r", "-z", "--full-tree", skill.commit, "--", `${skill.directory}/`],
          signal,
        );
        if (listed.code !== 0)
          return {
            ok: false,
            error: { code: "skill_invalid", message: `no directory ${skill.directory}` },
          };
        const files: SkillFile[] = [];
        for (const entry of listed.stdout.toString("utf8").split("\0").filter(Boolean)) {
          const tab = entry.indexOf("\t");
          const [mode, type, object] = entry.slice(0, tab).split(" ") as [string, string, string];
          const path = entry.slice(tab + 1).slice(skill.directory.length + 1);
          if (type !== "blob" || mode === "120000") {
            return {
              ok: false,
              error: {
                code: "skill_invalid",
                message: `${path} is a ${mode === "120000" ? "symlink" : type}; skills hold plain files only`,
              },
            };
          }
          if (files.length >= MAX_SKILL_FILES) {
            return {
              ok: false,
              error: { code: "skill_invalid", message: `more than ${MAX_SKILL_FILES} files` },
            };
          }
          const blob = await run(dir, ["cat-file", "blob", object], signal);
          if (blob.code !== 0)
            return {
              ok: false,
              error: { code: "skill_fetch_failed", message: `can't read ${path}` },
            };
          files.push({ path, content: new Uint8Array(blob.stdout) });
        }
        if (files.length === 0) {
          return {
            ok: false,
            error: { code: "skill_invalid", message: `no files under ${skill.directory}` },
          };
        }
        return { ok: true, value: files };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

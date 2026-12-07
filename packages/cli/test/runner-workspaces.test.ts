import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import type { Exec } from "@agentrail/hosted-runner";
import { describe, expect, it } from "vitest";
import {
  ensureWorkspaceRepo,
  resolveWorkspaceDir,
  resolveWorkspaceRepoDir,
} from "../src/runner-workspaces.ts";

describe("runner workspace cache", () => {
  it("resolves defaults for POSIX and Windows and prefers a flag over the environment", () => {
    expect(resolveWorkspaceDir(undefined, {}, "/tmp", "linux", "/home/dev")).toBe(
      "/home/dev/.agentrail/workspaces",
    );
    expect(
      resolveWorkspaceDir(
        undefined,
        { LOCALAPPDATA: "C:\\AppData" },
        "C:\\work",
        "win32",
        "C:\\Users\\dev",
      ),
    ).toBe(win32.join("C:\\AppData", "Agentrail", "workspaces"));
    expect(resolveWorkspaceDir("flag", { FACTORY_WORKSPACE_DIR: "env" }, "/tmp", "linux")).toBe(
      "/tmp/flag",
    );
  });

  it("rejects traversal, invalid slugs and Windows device names", () => {
    const cwd = process.cwd();
    expect(resolveWorkspaceRepoDir(cwd, "org/project.name")).toBe(join(cwd, "org", "project.name"));
    expect(resolveWorkspaceRepoDir(cwd, "org/.github")).toBe(join(cwd, "org", ".github"));
    for (const slug of [
      "../repo",
      "owner/..",
      "owner/repo/extra",
      "owner\\repo",
      "owner/a:b",
      "owner/a.",
      "NUL/repo",
      "owner/COM1.txt",
      "owner/a\n",
    ]) {
      expect(() => resolveWorkspaceRepoDir(cwd, slug)).toThrow();
    }
  });

  it("clones into staging, reuses the finished checkout, and leaves a cache miss empty", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "sf-runner-workspaces-"));
    const remoteUrl = "https://forge.example.test/owner/project.git";
    const calls: string[][] = [];
    const exec: Exec = async (program, args) => {
      calls.push([program, ...args]);
      if (args[0] === "clone") {
        await mkdir(join(String(args.at(-1)), ".git"), { recursive: true });
      }
      return "";
    };
    const options = { signal: new AbortController().signal, exec };
    try {
      expect(await ensureWorkspaceRepo(cwd, "owner/project", options)).toBeUndefined();
      expect(await readdir(cwd)).toEqual([]);
      const dir = join(cwd, "owner", "project");
      expect(await ensureWorkspaceRepo(cwd, "owner/project", { ...options, remoteUrl })).toBe(dir);
      expect(await ensureWorkspaceRepo(cwd, "owner/project", options)).toBe(dir);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.slice(0, -1)).toEqual(["git", "clone", "--", remoteUrl]);
      expect(await ensureWorkspaceRepo(cwd, "owner/project", { ...options, remoteUrl })).toBe(dir);
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual(["git", "fetch", "--prune", "origin"]);
      expect(await readdir(join(cwd, "owner"))).toEqual(["project"]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("rejects redirected cache entries and clone transports outside HTTPS and SSH", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "sf-runner-workspaces-"));
    const signal = new AbortController().signal;
    try {
      await symlink(cwd, join(cwd, "linked"), "junction");
      await expect(ensureWorkspaceRepo(cwd, "linked/project", { signal })).rejects.toThrow();
      await expect(
        ensureWorkspaceRepo(cwd, "owner/project", { signal, remoteUrl: "file:///owner/project" }),
      ).rejects.toThrow();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

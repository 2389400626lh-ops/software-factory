import { access, chmod, readFile, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  bundleDigest,
  checkTextSkill,
  computeLock,
  formatLock,
  MAX_BUNDLE_MCP,
  MAX_BUNDLE_SKILLS,
  MAX_BYTES,
  openGitTree,
  parseLock,
  parseManifest,
  type ResourceFile,
  skillDigest,
} from "../src/index.ts";
import { compareVersions } from "../src/version.ts";
import { git, makeCatalog, signal } from "./fixture.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const file = (path: string, content: string, executable?: boolean): ResourceFile => ({
  path,
  content: enc(content),
  ...(executable ? { executable } : {}),
});

describe("digests", () => {
  const files = [file("b.md", "two\n"), file("SKILL.md", "---\nname: x\n---\n")];

  it("are stable: a change to this format changes every pin in every catalog", () => {
    // The literal was computed outside this code (Python), from the format documented in digest.ts.
    expect(skillDigest("acme/x", "1.0.0", files)).toBe(
      "sha256:6394324606f3ab93104766f442453959890a55be94a4482d9f502872fd98f9ba",
    );
  });

  it("don't depend on file order, and cover paths, bytes, the executable bit and identity", () => {
    const base = skillDigest("acme/x", "1.0.0", files);
    expect(skillDigest("acme/x", "1.0.0", [...files].reverse())).toBe(base);
    expect(
      skillDigest("acme/x", "1.0.0", [file("b.md", "two\n", true), files[1] as ResourceFile]),
    ).not.toBe(base);
    expect(
      skillDigest("acme/x", "1.0.0", [file("c.md", "two\n"), files[1] as ResourceFile]),
    ).not.toBe(base);
    expect(skillDigest("acme/x", "1.0.1", files)).not.toBe(base);
    expect(skillDigest("acme/y", "1.0.0", files)).not.toBe(base);
  });

  it("make a bundle's pin cover its skills' pins, in order", () => {
    const a = { id: "acme/a", version: "1.0.0", digest: `sha256:${"a".repeat(64)}` };
    const b = { id: "acme/b", version: "1.0.0", digest: `sha256:${"b".repeat(64)}` };
    const base = bundleDigest("acme/x", "1.0.0", files, [a, b]);
    expect(bundleDigest("acme/x", "1.0.0", files, [b, a])).not.toBe(base);
    expect(
      bundleDigest("acme/x", "1.0.0", files, [a, { ...b, digest: `sha256:${"c".repeat(64)}` }]),
    ).not.toBe(base);
  });
});

describe("the lock", () => {
  it("round-trips, and refuses anything but digests keyed by id@version", () => {
    const lock = computeLock({
      bundles: [
        {
          id: "acme/b",
          version: "1.0.0",
          files: [file("bundle.yaml", "agent: acme/b\nversion: 1.0.0\nskills: [acme/s@1.0.0]\n")],
        },
      ],
      skills: [{ id: "acme/s", version: "1.0.0", files: [file("SKILL.md", "hi\n")] }],
    });
    const parsed = parseLock(formatLock(lock));
    expect(parsed).toEqual({ ok: true, value: lock });
    expect(parseLock('{"lockVersion":2}').ok).toBe(false);
    expect(parseLock('{"lockVersion":1,"skills":{"acme/s":"sha256:00"}}').ok).toBe(false);
    expect(parseLock('{"lockVersion":1,"extra":{}}').ok).toBe(false);
    expect(() =>
      computeLock({
        bundles: [
          {
            id: "acme/b",
            version: "1.0.0",
            files: [
              file("bundle.yaml", "agent: acme/b\nversion: 1.0.0\nskills: [acme/gone@1.0.0]\n"),
            ],
          },
        ],
        skills: [],
      }),
    ).toThrow("which the catalog lacks");
  });
});

describe("bundle.yaml", () => {
  const manifest = (yaml: string, more: ResourceFile[] = []) =>
    parseManifest([file("bundle.yaml", yaml), ...more]);

  it("accepts the documented fields", () => {
    const got = manifest(
      "agent: acme/b\nversion: 1.0.0\nskills: [acme/s@1.0.0]\nprompts: [p.md]\nmcp:\n  - { server: github, url: 'http://127.0.0.1:7400/mcp/github' }\n",
      [file("p.md", "hello\n")],
    );
    expect(got.ok ? got.value : got.message).toEqual({
      agent: "acme/b",
      version: "1.0.0",
      skills: [{ id: "acme/s", version: "1.0.0" }],
      prompts: ["p.md"],
      mcp: [{ server: "github", url: "http://127.0.0.1:7400/mcp/github" }],
    });
  });

  it("refuses credentials in a gateway URL, unknown keys, missing prompts and clashing skill names", () => {
    const bad = [
      "agent: acme/b\nversion: 1.0.0\nmcp: [{ server: s, url: 'https://user:test-token-1@gw.example.test/mcp' }]\n",
      "agent: acme/b\nversion: 1.0.0\nmcp: [{ server: s, url: 'https://gw.example.test/mcp?token=test-token-1' }]\n",
      "agent: acme/b\nversion: 1.0.0\nmcp: [{ server: s, url: 'http://gw.example.test/mcp' }]\n",
      "agent: acme/b\nversion: 1.0.0\nmcp: [{ server: s, url: 'https://gw.example.test/mcp', env: {} }]\n",
      "agent: acme/b\nversion: 1.0.0\nhooks: [x]\n",
      "agent: acme/b\nversion: 1.0.0\nprompts: [missing.md]\n",
      "agent: acme/b\nversion: 1.0.0\nprompts: [../escape.md]\n",
      "agent: acme/b\nversion: 1.0.0\nskills: [acme/s@1.0.0, other/s@1.0.0]\n",
      "agent: acme/b\nversion: latest\n",
    ];
    for (const yaml of bad) expect(manifest(yaml).ok, yaml).toBe(false);
  });

  it("names at most so many skills and MCP servers", () => {
    const skills = (n: number) =>
      `skills: [${Array.from({ length: n }, (_, i) => `acme/s${i}@1.0.0`).join(", ")}]\n`;
    const mcp = (n: number) =>
      `mcp:\n${Array.from({ length: n }, (_, i) => `  - { server: s${i}, url: 'https://gw.example.test/mcp/s${i}' }\n`).join("")}`;
    const head = "agent: acme/b\nversion: 1.0.0\n";
    expect(manifest(head + skills(MAX_BUNDLE_SKILLS)).ok).toBe(true);
    expect(manifest(head + skills(MAX_BUNDLE_SKILLS + 1))).toMatchObject({
      ok: false,
      message: expect.stringContaining("names more than"),
    });
    expect(manifest(head + mcp(MAX_BUNDLE_MCP)).ok).toBe(true);
    expect(manifest(head + mcp(MAX_BUNDLE_MCP + 1)).ok).toBe(false);
  });
});

describe("text skills", () => {
  const skill = "---\nname: notes\ndescription: Take notes.\n---\nBody\n";
  it("hold UTF-8 text only, with a name and a description", () => {
    expect(checkTextSkill("acme/notes", [file("SKILL.md", skill)])).toBeUndefined();
    expect(
      checkTextSkill("acme/notes", [file("SKILL.md", skill), file("run.sh", "x", true)]),
    ).toContain("executable");
    expect(
      checkTextSkill("acme/notes", [
        file("SKILL.md", skill),
        { path: "a.bin", content: new Uint8Array([0xff, 0xfe]) },
      ]),
    ).toContain("isn't UTF-8 text");
    expect(checkTextSkill("acme/notes", [file("SKILL.md", "no front matter\n")])).toContain(
      "front matter",
    );
    expect(
      checkTextSkill("acme/notes", [file("SKILL.md", "---\nname: other\ndescription: x\n---\n")]),
    ).toContain('names it "other"');
    expect(checkTextSkill("acme/notes", [file("README.md", "x")])).toContain("no SKILL.md");
    expect(checkTextSkill("acme/notes", [file("SKILL.md", skill), file("../x", "y")])).toContain(
      "unsafe path",
    );
  });
});

describe("versions", () => {
  it("compare by semantic version precedence", () => {
    const sorted = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
      "1.2.0",
      "1.10.0",
      "2.0.0",
    ];
    for (let i = 0; i + 1 < sorted.length; i++) {
      expect(
        compareVersions(sorted[i] as string, sorted[i + 1] as string),
        `${sorted[i]} < ${sorted[i + 1]}`,
      ).toBe(-1);
      expect(compareVersions(sorted[i + 1] as string, sorted[i] as string)).toBe(1);
    }
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  });
});

describe("the git reader", () => {
  it("refuses symlinks, unknown commits and non-https URLs, and reads file: only when allowed", async () => {
    const catalog = await makeCatalog();
    try {
      await symlink(
        "/etc/passwd",
        join(catalog.repo, ".factory/resources/skills/acme/tdd/1.0.0/passwd"),
      );
      const commit = await catalog.commitFiles({}, "a symlink");
      const opened = await openGitTree(catalog.repo, commit, {}, signal);
      if (!opened.ok) throw new Error(opened.error.message);
      const linked = await opened.value.files(".factory/resources/skills/acme/tdd/1.0.0", signal);
      expect(linked.ok ? undefined : linked.error.message).toContain("is a symlink");
      const none = await opened.value.files(".factory/resources/skills/acme/none", signal);
      expect(none).toEqual({ ok: true, value: [] });
      expect(await opened.value.file(".factory/resources/nothing.json", signal)).toEqual({
        ok: true,
        value: undefined,
      });
      await opened.value.close();

      const unknown = await openGitTree(catalog.repo, "e".repeat(40), {}, signal);
      expect(unknown.ok ? undefined : unknown.error.code).toBe("resource_not_found");
      expect((await openGitTree(catalog.repo, "HEAD", {}, signal)).ok).toBe(false);
      const fileUrl = `file://${catalog.repo}`;
      const strict = await openGitTree(fileUrl, commit, {}, signal);
      expect(strict.ok ? undefined : strict.error.code).toBe("resource_invalid");
      const allowed = await openGitTree(fileUrl, commit, { allowFileUrls: true }, signal);
      if (!allowed.ok) throw new Error(allowed.error.message);
      const lock = await allowed.value.file(".factory/resources/resources.lock.json", signal);
      expect(lock.ok && lock.value !== undefined).toBe(true);
      await allowed.value.close();
      const gone = await openGitTree(fileUrl, "d".repeat(40), { allowFileUrls: true }, signal);
      expect(gone.ok ? undefined : gone.error).toMatchObject({
        code: "resource_unavailable",
        retryable: true,
      });
      expect(await git(catalog.repo, ["status", "--porcelain"])).toBe("");
    } finally {
      await catalog.cleanup();
    }
  }, 30_000);

  /** A `git` that logs each call's arguments, then runs the real one. */
  async function loggingGit(dir: string): Promise<{ bin: string; reads: () => Promise<number> }> {
    let real = "";
    for (const d of (process.env.PATH ?? "").split(delimiter)) {
      try {
        await access(join(d, "git"));
        real = join(d, "git");
        break;
      } catch {}
    }
    const log = join(dir, "git.log");
    const bin = join(dir, "logging-git");
    await writeFile(log, "");
    await writeFile(bin, `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real}' "$@"\n`);
    await chmod(bin, 0o755);
    const reads = async () =>
      (await readFile(log, "utf8")).split("\n").filter((l) => l.startsWith("cat-file blob")).length;
    return { bin, reads };
  }

  it("stops reading blobs once a shared budget would be crossed", async () => {
    const catalog = await makeCatalog();
    try {
      const twenty = `${"x".repeat(19)}\n`;
      const commit = await catalog.commitFiles(
        {
          "skills/acme/big/1.0.0/a.md": twenty,
          "skills/acme/big/1.0.0/b.md": twenty,
          "skills/acme/big/1.0.0/c.md": twenty,
        },
        "three files of 20 bytes",
      );
      const { bin, reads } = await loggingGit(catalog.dir);
      const opened = await openGitTree(catalog.repo, commit, { git: bin }, signal);
      if (!opened.ok) throw new Error(opened.error.message);
      const budget = { files: 10, bytes: 30 };
      const got = await opened.value.files(
        ".factory/resources/skills/acme/big/1.0.0",
        signal,
        budget,
      );
      expect(got.ok ? undefined : got.error).toMatchObject({
        code: "resource_invalid",
        message: expect.stringContaining("read budget"),
      });
      // The first blob fit; the second would have crossed the budget, so it wasn't read.
      expect(await reads()).toBe(1);
      expect(budget).toEqual({ files: 9, bytes: 10 });
      // A single file read takes from the same budget.
      const one = await opened.value.file(
        ".factory/resources/skills/acme/big/1.0.0/a.md",
        signal,
        budget,
      );
      expect(one.ok ? undefined : one.error.code).toBe("resource_invalid");
      expect(await reads()).toBe(1);
      await opened.value.close();
    } finally {
      await catalog.cleanup();
    }
  }, 30_000);

  it("refuses a directory over the size limit from its listing, reading nothing", async () => {
    const catalog = await makeCatalog();
    try {
      const commit = await catalog.commitFiles(
        {
          "skills/acme/huge/1.0.0/SKILL.md": "---\nname: huge\n---\n",
          "skills/acme/huge/1.0.0/blob.txt": "y".repeat(MAX_BYTES + 1),
        },
        "over 4 MiB in one skill",
      );
      const { bin, reads } = await loggingGit(catalog.dir);
      const opened = await openGitTree(catalog.repo, commit, { git: bin }, signal);
      if (!opened.ok) throw new Error(opened.error.message);
      const got = await opened.value.files(".factory/resources/skills/acme/huge/1.0.0", signal);
      expect(got.ok ? undefined : got.error.message).toContain("larger than");
      const one = await opened.value.file(
        ".factory/resources/skills/acme/huge/1.0.0/blob.txt",
        signal,
      );
      expect(one.ok ? undefined : one.error.message).toContain("larger than");
      expect(await reads()).toBe(0);
      await opened.value.close();
    } finally {
      await catalog.cleanup();
    }
  }, 30_000);
});

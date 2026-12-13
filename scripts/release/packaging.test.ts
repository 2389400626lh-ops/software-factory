import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checksums,
  copyGateway,
  entryMode,
  signingIdentity,
  writeTarGz,
  writeZipArchive,
} from "./build.ts";
import {
  archiveEntries,
  hostTarget,
  layout,
  ROOT,
  selectTargets,
  TARGETS,
  type Target,
  version,
} from "./layout.ts";
import { archiveListing, checkInventory, extractArchive, muslTarget } from "./smoke.ts";
import { dosDateTime, extractZip, readZip, writeZip } from "./zip.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p1-f12-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function releaseInventoryFixture(target: Target = "linux-x64") {
  const host = layout(target);
  const prefix = join(dir, host.directory);
  const web = join(prefix, host.web);
  cpSync(join(ROOT, "apps/web/public"), web, { recursive: true });
  copyGateway(join(ROOT, "go/factory-net"), join(prefix, host.gateway));
  mkdirSync(join(prefix, "bin"));
  for (const file of [
    "CHANGELOG.md",
    "LICENSE",
    "NOTICE",
    "README.md",
    "THIRD_PARTY.md",
    "share/factory/DEPENDENCY_NOTICES.txt",
    `${host.web}/THIRD_PARTY_WEB.md`,
    host.factory,
    host.factoryNet,
  ]) {
    writeFileSync(join(prefix, file), "");
  }
  writeFileSync(
    join(web, "index.html"),
    '<script src="/assets/index-AbCd1234.js"></script><link href="/assets/index-EfGh5678.css">',
  );
  const assets = join(web, "assets");
  mkdirSync(assets);
  for (const chunk of [
    "index-AbCd1234.js",
    "index-EfGh5678.css",
    "ApprovalsTab-PqRs_9-0.js",
    "outfit-latin-wght-normal-Ij_K9lMn.woff2",
    "chakra-petch-latin-600-normal-OpQr2sTu.woff",
  ]) {
    writeFileSync(join(assets, chunk), "");
  }
  const builtAssets = join(dir, "built-assets");
  cpSync(assets, builtAssets, { recursive: true });
  return {
    assets,
    host,
    prefix,
    builtAssets,
    check() {
      const archive = join(dir, host.archive);
      if (host.archiveFormat === "zip") writeZipArchive(dir, host.directory, archive, 0);
      else execFileSync("tar", ["-czf", basename(archive), host.directory], { cwd: dir });
      checkInventory(archive, dir, host, builtAssets);
    },
  };
}

it("accepts a release inventory with code-split web chunks and bundled fonts", () => {
  expect(() => releaseInventoryFixture().check()).not.toThrow();
});

it("rejects a release inventory missing a built web chunk", () => {
  const { assets, check } = releaseInventoryFixture();
  const file = "ApprovalsTab-PqRs_9-0.js";
  rmSync(join(assets, file));
  expect(check).toThrow(file);
});

it("rejects unexpected web assets, including hashed chunks absent from the build", () => {
  const { assets, check } = releaseInventoryFixture();
  for (const file of [
    "index-AbCd1234.js.map",
    "stray.txt",
    "Unused-AbCd1234.js",
    "Unused-AbCd1234.woff2",
  ]) {
    writeFileSync(join(assets, file), "");
    expect(check).toThrow(file);
    rmSync(join(assets, file));
  }
  mkdirSync(join(assets, "nested"));
  expect(check).toThrow("nested");
});

it("stages only the gateway build inputs even with extra local files", () => {
  const src = join(dir, "source");
  for (const path of ["go.mod", "Dockerfile.gateway", "internal/gateway", "cmd/egress-image"])
    cpSync(join(ROOT, "go/factory-net", path), join(src, path), { recursive: true });
  writeFileSync(join(src, "internal/gateway/local-only"), "");
  copyGateway(src, join(dir, "stage"));
  expect(archiveEntries(dir, "stage")).toEqual([
    "stage",
    "stage/Dockerfile",
    "stage/cmd",
    "stage/cmd/egress-image",
    "stage/cmd/egress-image/main.go",
    "stage/go.mod",
    "stage/internal",
    "stage/internal/gateway",
    "stage/internal/gateway/connect.go",
    "stage/internal/gateway/gateway.go",
  ]);
});

it("admits exactly the tracked workspace manifests and lockfile to the agent image context", () => {
  const { workspaces } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    workspaces: string[];
  };
  const manifests = execFileSync(
    "git",
    ["ls-files", ...workspaces.map((w) => `:(glob)${w}/package.json`)],
    { cwd: ROOT, encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/);
  const patterns = readFileSync(join(ROOT, "action/runner/Dockerfile.agent.dockerignore"), "utf8")
    .trim()
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("#"));
  expect(patterns.shift()).toBe("**");
  expect(patterns.sort()).toEqual(
    ["bun.lock", "package.json", ...manifests].map((f) => `!${f}`).sort(),
  );
});

interface WorkflowJob {
  permissions?: Record<string, string>;
  steps: { id?: string; run?: string; uses?: string }[];
}
const workflow = Bun.YAML.parse(
  readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8"),
) as {
  permissions: Record<string, string>;
  jobs: Record<"build" | "release" | "attest", WorkflowJob>;
};

it("confines attestation permissions to the artifact-only job", () => {
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.jobs.build.permissions ?? workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.jobs.release.permissions).toEqual({ contents: "write" });
  expect(workflow.jobs.attest.permissions?.["id-token"]).toBe("write");
  expect(workflow.jobs.attest.steps.map((s) => s.uses?.split("@")[0])).toEqual([
    "actions/download-artifact",
    "actions/attest-build-provenance",
  ]);
});

it("rejects off-main commits and moved tags before drafting", () => {
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "tag.gpgsign=false",
        ...args,
      ],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "packages/cli"), { recursive: true });
  writeFileSync(join(dir, "packages/cli/package.json"), '{"version":"1.0.0"}');
  git("add", "packages");
  git("commit", "-qm", "release");
  const built = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", built);
  git("tag", "-a", "v1.0.0", "-m", "release");
  mkdirSync(join(dir, "release"));
  // Replace the forge client entirely. Git fetches the tag from this local repository.
  const run = (job: WorkflowJob, id: string) => {
    const script = job.steps.find((s) => s.id === id)?.run;
    if (!script) throw new Error(`missing workflow step ${id}`);
    const runner = mkdtempSync(join(dir, "runner-"));
    return spawnSync("bash", ["-ec", `gh() { echo "$*"; };\n${script}`], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        GIT_CONFIG_NOSYSTEM: "1",
        GITHUB_REF_TYPE: "tag",
        GITHUB_REF_NAME: "v1.0.0",
        GITHUB_REF: "refs/tags/v1.0.0",
        GITHUB_OUTPUT: join(runner, "output"),
        RUNNER_TEMP: runner,
        BUILT_COMMIT: built,
        GITHUB_SERVER_URL: dir,
        GITHUB_REPOSITORY: "",
      },
    });
  };
  expect(run(workflow.jobs.build, "revision").status).toBe(0);
  const valid = run(workflow.jobs.release, "draft");
  expect(valid.status).toBe(0);
  expect(valid.stdout).toContain("release create");
  git("commit", "--allow-empty", "-qm", "off-main");
  expect(run(workflow.jobs.build, "revision").status).toBe(1);
  git("tag", "-f", "v1.0.0");
  const moved = run(workflow.jobs.release, "draft");
  expect(moved.status).toBe(1);
  expect(moved.stderr).toContain("Release tag moved");
  expect(moved.stdout).not.toContain("release create");
});

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

describe("release targets", () => {
  it("lists the eight production targets", () => {
    expect([...TARGETS]).toEqual([
      "darwin-arm64",
      "darwin-x64",
      "linux-x64",
      "linux-arm64",
      "linux-x64-musl",
      "linux-arm64-musl",
      "windows-x64",
      "windows-arm64",
    ]);
  });

  it("describes each target's toolchains, archive and executables", () => {
    const rows = TARGETS.map((target) => {
      const l = layout(target);
      return [l.os, l.arch, l.libc, l.bunTarget, l.goos, l.goarch, l.archiveFormat, l.factory];
    });
    expect(rows).toEqual([
      [
        "darwin",
        "arm64",
        undefined,
        "bun-darwin-arm64",
        "darwin",
        "arm64",
        "tar.gz",
        "bin/factory",
      ],
      ["darwin", "x64", undefined, "bun-darwin-x64", "darwin", "amd64", "tar.gz", "bin/factory"],
      ["linux", "x64", "glibc", "bun-linux-x64", "linux", "amd64", "tar.gz", "bin/factory"],
      ["linux", "arm64", "glibc", "bun-linux-arm64", "linux", "arm64", "tar.gz", "bin/factory"],
      ["linux", "x64", "musl", "bun-linux-x64-musl", "linux", "amd64", "tar.gz", "bin/factory"],
      ["linux", "arm64", "musl", "bun-linux-arm64-musl", "linux", "arm64", "tar.gz", "bin/factory"],
      [
        "windows",
        "x64",
        undefined,
        "bun-windows-x64",
        "windows",
        "amd64",
        "zip",
        "bin/factory.exe",
      ],
      [
        "windows",
        "arm64",
        undefined,
        "bun-windows-arm64",
        "windows",
        "arm64",
        "zip",
        "bin/factory.exe",
      ],
    ]);
  });

  it("names archives and directories after the version and target", () => {
    const windows = layout("windows-arm64");
    expect(windows).toMatchObject({
      directory: `factory-${version}-windows-arm64`,
      archive: `factory-${version}-windows-arm64.zip`,
      exe: ".exe",
      factoryNet: "bin/factory-net.exe",
      web: "share/factory/web",
      gateway: "share/factory/gateway",
    });
    const musl = layout("linux-x64-musl");
    expect(musl).toMatchObject({
      directory: `factory-${version}-linux-x64-musl`,
      archive: `factory-${version}-linux-x64-musl.tar.gz`,
      exe: "",
      factoryNet: "bin/factory-net",
    });
    expect(new Set(TARGETS.map((t) => layout(t).archive)).size).toBe(TARGETS.length);
  });

  it("maps the host platform, architecture and libc to a target", () => {
    const host = (platform: string, arch: string, musl = false) =>
      hostTarget({ platform, arch, musl });
    expect(host("darwin", "arm64")).toBe("darwin-arm64");
    expect(host("darwin", "x64", true)).toBe("darwin-x64");
    expect(host("linux", "x64")).toBe("linux-x64");
    expect(host("linux", "arm64")).toBe("linux-arm64");
    expect(host("linux", "x64", true)).toBe("linux-x64-musl");
    expect(host("linux", "arm64", true)).toBe("linux-arm64-musl");
    expect(host("win32", "x64")).toBe("windows-x64");
    expect(host("win32", "arm64", true)).toBe("windows-arm64");
    expect(() => host("win32", "ia32")).toThrow("unsupported release host: win32-ia32");
    expect(() => host("freebsd", "x64")).toThrow("unsupported release host: freebsd-x64");
    expect(() => host("windows", "x64")).not.toThrow();
    expect(TARGETS).toContain(hostTarget());
  });

  it("selects all, listed or host targets", () => {
    const host = () => "linux-arm64-musl" as const;
    expect(selectTargets(true, undefined, host)).toEqual(TARGETS);
    expect(selectTargets(false, undefined, host)).toEqual(["linux-arm64-musl"]);
    expect(
      selectTargets(false, "windows-x64,linux-x64-musl,windows-x64,darwin-arm64", host),
    ).toEqual(["windows-x64", "linux-x64-musl", "darwin-arm64"]);
    expect(() => selectTargets(true, "linux-x64", host)).toThrow("choose either");
    expect(() => selectTargets(false, "win32-x64", host)).toThrow('"win32-x64"');
    expect(() => selectTargets(false, "linux-x64-gnu", host)).toThrow('"linux-x64-gnu"');
  });

  it("smoke-tests the Alpine archive native to the host architecture", () => {
    expect(muslTarget("arm64")).toBe("linux-arm64-musl");
    expect(muslTarget("x64")).toBe("linux-x64-musl");
  });

  it("signs Darwin binaries ad hoc unless an identity is configured", () => {
    expect(signingIdentity({})).toBe("-");
    expect(signingIdentity({ APPLE_SIGNING_IDENTITY: "  " })).toBe("-");
    expect(
      signingIdentity({ APPLE_SIGNING_IDENTITY: "Developer ID Application: Test (TEST)" }),
    ).toBe("Developer ID Application: Test (TEST)");
  });

  it("marks directories and bin/ executables 0755 and other files 0644", () => {
    expect(entryMode("pkg", "pkg", true)).toBe(0o755);
    expect(entryMode("pkg", "pkg/share/web", true)).toBe(0o755);
    expect(entryMode("pkg", "pkg/bin/factory.exe", false)).toBe(0o755);
    expect(entryMode("pkg", "pkg/README.md", false)).toBe(0o644);
    expect(entryMode("pkg", "pkg/binary", false)).toBe(0o644);
  });
});

describe("deterministic archives", () => {
  function tree(root: string, mtime: number) {
    const top = join(root, "pkg");
    mkdirSync(join(top, "bin"), { recursive: true });
    mkdirSync(join(top, "share/web/assets"), { recursive: true });
    writeFileSync(join(top, "bin/factory.exe"), Buffer.alloc(4096, 7));
    writeFileSync(join(top, "bin/factory-net.exe"), "MZ");
    writeFileSync(join(top, "share/web/index.html"), "<!doctype html>".repeat(100));
    writeFileSync(join(top, "share/web/assets/empty.css"), "");
    writeFileSync(join(top, "README.md"), "# readme\n");
    writeFileSync(join(top, "\u00e9t\u00e9.txt"), "utf-8 name");
    for (const entry of archiveEntries(root, "pkg")) {
      chmodSync(join(root, entry), statSync(join(root, entry)).isDirectory() ? 0o700 : 0o600);
      utimesSync(join(root, entry), mtime, mtime);
    }
  }

  it("writes byte-identical ZIPs regardless of on-disk times and modes", () => {
    const epoch = 1_767_225_600; // 2026-01-01T00:00:00Z
    tree(join(dir, "a"), 1_000_000_000);
    tree(join(dir, "b"), 1_700_000_000);
    writeZipArchive(join(dir, "a"), "pkg", join(dir, "a.zip"), epoch);
    writeZipArchive(join(dir, "b"), "pkg", join(dir, "b.zip"), epoch);
    expect(sha256(join(dir, "a.zip"))).toBe(sha256(join(dir, "b.zip")));
    writeZipArchive(join(dir, "a"), "pkg", join(dir, "c.zip"), epoch + 2);
    expect(sha256(join(dir, "c.zip"))).not.toBe(sha256(join(dir, "a.zip")));
  });

  it("stores byte-ordered entries with modes, timestamps and contents that read back", () => {
    tree(dir, 1_000_000_000);
    const zip = join(dir, "pkg.zip");
    writeZipArchive(dir, "pkg", zip, 1_767_225_600);
    const entries = readZip(zip);
    expect(entries.map((e) => e.name)).toEqual(archiveEntries(dir, "pkg"));
    expect(archiveListing(zip)).toEqual(archiveEntries(dir, "pkg"));
    const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
    expect(byName.pkg).toMatchObject({ directory: true, mode: 0o755 });
    expect(byName["pkg/bin/factory.exe"]).toMatchObject({
      directory: false,
      mode: 0o755,
      method: 8,
    });
    expect(byName["pkg/bin/factory-net.exe"]).toMatchObject({ mode: 0o755, method: 0 });
    expect(byName["pkg/README.md"]?.mode).toBe(0o644);
    expect(byName["pkg/\u00e9t\u00e9.txt"]?.data().toString()).toBe("utf-8 name");
    expect(byName["pkg/share/web/assets/empty.css"]?.data().length).toBe(0);
    expect(byName["pkg/bin/factory.exe"]?.data()).toEqual(Buffer.alloc(4096, 7));
    const { date, time } = dosDateTime(1_767_225_600);
    for (const entry of entries) expect([entry.date, entry.time]).toEqual([date, time]);
  });

  it("extracts ZIPs with their contents and Unix modes", () => {
    tree(join(dir, "src"), 1_000_000_000);
    const zip = join(dir, "pkg.zip");
    writeZipArchive(join(dir, "src"), "pkg", zip, 1_767_225_600);
    extractArchive(zip, join(dir, "out"));
    expect(archiveEntries(join(dir, "out"), "pkg")).toEqual(
      archiveEntries(join(dir, "src"), "pkg"),
    );
    expect(readFileSync(join(dir, "out/pkg/share/web/index.html"), "utf8")).toBe(
      "<!doctype html>".repeat(100),
    );
    if (process.platform !== "win32") {
      expect(statSync(join(dir, "out/pkg/bin/factory.exe")).mode & 0o777).toBe(0o755);
      expect(statSync(join(dir, "out/pkg/README.md")).mode & 0o777).toBe(0o644);
    }
  });

  it("produces ZIPs that system unzip accepts", () => {
    tree(dir, 1_000_000_000);
    const zip = join(dir, "pkg.zip");
    writeZipArchive(dir, "pkg", zip, 1_767_225_600);
    const test = spawnSync("unzip", ["-tq", zip], { encoding: "utf8" });
    if (test.error) return; // unzip is not installed on this runner
    expect(test.status).toBe(0);
    const out = join(dir, "unzipped");
    expect(spawnSync("unzip", ["-q", zip, "-d", out]).status).toBe(0);
    expect(readFileSync(join(out, "pkg/README.md"), "utf8")).toBe("# readme\n");
    expect(statSync(join(out, "pkg/bin/factory.exe")).mode & 0o777).toBe(0o755);
  });

  it("encodes MS-DOS timestamps in UTC and clamps dates before 1980", () => {
    // 2026-01-02T03:04:06Z
    expect(dosDateTime(1_767_323_046)).toEqual({
      date: ((2026 - 1980) << 9) | (1 << 5) | 2,
      time: (3 << 11) | (4 << 5) | 3,
    });
    expect(dosDateTime(0)).toEqual({ date: (1 << 5) | 1, time: 0 });
  });

  it("refuses unsafe entry names and corrupt data", () => {
    writeFileSync(join(dir, "file"), "data");
    for (const name of ["../escape", "/abs", "C:/drive", "a\\b", "a/../../b"])
      expect(() =>
        writeZip(join(dir, "bad.zip"), [{ name, path: join(dir, "file"), mode: 0o644 }], 0),
      ).toThrow("unsafe ZIP entry name");
    const zip = join(dir, "ok.zip");
    writeZip(zip, [{ name: "file", path: join(dir, "file"), mode: 0o644 }], 0);
    const bytes = readFileSync(zip);
    const first = 30 + "file".length + 9; // first stored data byte, after the timestamp extra
    bytes.writeUInt8(bytes.readUInt8(first) ^ 0xff, first);
    writeFileSync(zip, bytes);
    expect(() => readZip(zip)[0]?.data()).toThrow("integrity check");
    expect(() => extractZip(zip, join(dir, "x"))).toThrow("integrity check");
    writeFileSync(join(dir, "not.zip"), "plain text");
    expect(() => readZip(join(dir, "not.zip"))).toThrow("not a ZIP archive");
  });

  it("writes byte-identical tarballs regardless of on-disk times and modes", async () => {
    tree(join(dir, "a"), 1_000_000_000);
    tree(join(dir, "b"), 1_700_000_000);
    await writeTarGz(join(dir, "a"), "pkg", join(dir, "a.tar.gz"), 1_767_225_600);
    await writeTarGz(join(dir, "b"), "pkg", join(dir, "b.tar.gz"), 1_767_225_600);
    expect(sha256(join(dir, "a.tar.gz"))).toBe(sha256(join(dir, "b.tar.gz")));
    expect(archiveListing(join(dir, "a.tar.gz"))).toEqual(archiveEntries(join(dir, "a"), "pkg"));
    // The tar manifest and intermediate .tar do not linger in the stage.
    expect(readdirSync(join(dir, "a"))).toEqual(["pkg"]);
  });

  it("checksums .tar.gz and .zip archives in byte order", async () => {
    const names = [
      layout("windows-x64").archive,
      layout("linux-x64-musl").archive,
      layout("darwin-arm64").archive,
      layout("linux-x64").archive,
    ];
    for (const name of names) writeFileSync(join(dir, name), name);
    const sums = await checksums(dir, names);
    const lines = sums.trimEnd().split("\n");
    expect(sums.endsWith("\n")).toBe(true);
    expect(lines.map((line) => line.split("  ")[1])).toEqual([
      layout("darwin-arm64").archive,
      layout("linux-x64-musl").archive,
      layout("linux-x64").archive,
      layout("windows-x64").archive,
    ]);
    for (const line of lines) {
      const [hash, name = ""] = line.split("  ");
      expect(hash).toBe(sha256(join(dir, name)));
    }
  });
});

describe("Windows release inventory", () => {
  it("accepts a .zip with .exe binaries and executable modes", () => {
    expect(() => releaseInventoryFixture("windows-x64").check()).not.toThrow();
  });

  it("rejects a Windows layout shipped as a tarball", () => {
    const { host, builtAssets } = releaseInventoryFixture("windows-arm64");
    const archive = join(dir, `${host.directory}.tar.gz`);
    execFileSync("tar", ["-czf", basename(archive), host.directory], { cwd: dir });
    expect(() => checkInventory(archive, dir, host, builtAssets)).toThrow("expected a zip archive");
  });

  it("rejects a Windows archive missing factory-net.exe", () => {
    const { prefix, host, check } = releaseInventoryFixture("windows-x64");
    rmSync(join(prefix, host.factoryNet));
    expect(check).toThrow();
  });
});

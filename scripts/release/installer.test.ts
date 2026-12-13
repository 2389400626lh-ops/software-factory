import { execFile, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checksums, writeTarGz, writeZipArchive } from "./build.ts";
import { homebrewFormula } from "./homebrew.ts";
import { hostTarget, ROOT, TARGETS, type Target } from "./layout.ts";
import { parseSha256Sums, releaseAsset } from "./sha256sums.ts";
import { MANIFEST_VERSION, PACKAGE_IDENTIFIER, wingetManifests } from "./winget.ts";

const VERSION = "9.9.9";
const INSTALL_SH = join(ROOT, "install/install.sh");
const INSTALL_PS1 = join(ROOT, "install/install.ps1");
const EPOCH = 1_700_000_000;

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "sf-dist-installer-")));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A synthetic release archive for `target`: shell-script stand-ins for the binaries. `factory`
 * prints the version, and logs any other invocation to $FACTORY_TEST_LOG.
 */
async function syntheticRelease(target: Target, out: string): Promise<string> {
  const stage = join(dir, `stage-${target}`);
  const name = `factory-${VERSION}-${target}`;
  const windows = target.startsWith("windows-");
  const exe = windows ? ".exe" : "";
  mkdirSync(join(stage, name, "bin"), { recursive: true });
  mkdirSync(join(stage, name, "share/factory/web"), { recursive: true });
  writeFileSync(
    join(stage, name, `bin/factory${exe}`),
    `#!/bin/sh\nif [ "$1" = --version ]; then echo ${VERSION}; else echo "$*" >> "$FACTORY_TEST_LOG"; fi\n`,
  );
  writeFileSync(join(stage, name, `bin/factory-net${exe}`), "#!/bin/sh\necho factory-net\n");
  writeFileSync(join(stage, name, "share/factory/web/index.html"), "<!doctype html>\n");
  mkdirSync(out, { recursive: true });
  const archive = `${name}.${windows ? "zip" : "tar.gz"}`;
  if (windows) writeZipArchive(stage, name, join(out, archive), EPOCH);
  else await writeTarGz(stage, name, join(out, archive), EPOCH);
  return archive;
}

/** Serves `root` read-only over HTTP on 127.0.0.1 and records each requested path. */
async function serve(root: string): Promise<{ server: Server; url: string; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    requests.push(path);
    const file = join(root, ...path.split("/").filter((part) => part && part !== ".."));
    if (!existsSync(file) || !lstatSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}`, requests };
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a command asynchronously, so the in-process HTTP server keeps answering. */
function run(command: string, args: string[], env: Record<string, string>): Promise<Run> {
  return new Promise((resolve) => {
    execFile(command, args, { cwd: dir, env, timeout: 60_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

describe.skipIf(process.platform === "win32")("install.sh", () => {
  async function setup(tamper = false) {
    const target = hostTarget();
    const releases = join(dir, "releases");
    const out = join(releases, `v${VERSION}`);
    const archive = await syntheticRelease(target, out);
    let sums = await checksums(out, [archive]);
    if (tamper) sums = sums.replace(/^[0-9a-f]/, (c) => (c === "0" ? "1" : "0"));
    writeFileSync(join(out, "SHA256SUMS"), sums);
    const served = await serve(releases);
    const home = join(dir, "home");
    mkdirSync(home);
    const installDir = join(home, "bin");
    const prefixDir = join(home, "agentrail");
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      FACTORY_VERSION: VERSION,
      FACTORY_RELEASE_BASE_URL: served.url,
      FACTORY_INSTALL_DIR: installDir,
      FACTORY_PREFIX_DIR: prefixDir,
      FACTORY_TEST_LOG: join(dir, "factory.log"),
    };
    return { target, archive, served, installDir, prefixDir, env };
  }

  it("verifies the checksum, links both commands and runs factory", async () => {
    const { target, archive, served, installDir, prefixDir, env } = await setup();
    try {
      const result = await run("sh", [INSTALL_SH], env);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`installing factory ${VERSION} for ${target}`);
      expect(result.stdout).toContain("checksum verified");
      expect(result.stdout).toContain(`export PATH="${installDir}:$PATH"`);
      expect(served.requests).toEqual([`/v${VERSION}/SHA256SUMS`, `/v${VERSION}/${archive}`]);

      const extracted = join(prefixDir, "versions", `factory-${VERSION}-${target}`);
      for (const command of ["factory", "factory-net"]) {
        const link = join(installDir, command);
        expect(lstatSync(link).isSymbolicLink()).toBe(true);
        expect(realpathSync(link)).toBe(join(extracted, "bin", command));
      }
      expect(existsSync(join(prefixDir, "current/share/factory/web/index.html"))).toBe(true);
      const version = spawnSync(join(installDir, "factory"), ["--version"], { encoding: "utf8" });
      expect(version.stdout.trim()).toBe(VERSION);

      // Reinstalling replaces the release in place; a PATH that has the directory gets no hint.
      const again = await run("sh", [INSTALL_SH], { ...env, PATH: `${installDir}:${env.PATH}` });
      expect(again.code).toBe(0);
      expect(again.stdout).not.toContain("is not on your PATH");
      expect(readdirSync(join(prefixDir, "versions"))).toEqual([`factory-${VERSION}-${target}`]);
    } finally {
      served.server.close();
    }
  });

  it("enrolls the runner and installs the service when asked", async () => {
    const { served, env } = await setup();
    try {
      const result = await run(
        "sh",
        [INSTALL_SH, "--enroll", "https://factory.example.test", "sfe_test-token", "--service"],
        env,
      );
      expect(result.code).toBe(0);
      expect(readFileSync(env.FACTORY_TEST_LOG, "utf8")).toBe(
        "runner enroll --url https://factory.example.test --token sfe_test-token\nrunner service install\n",
      );
    } finally {
      served.server.close();
    }
  });

  it("fails closed on a tampered checksum and installs nothing", async () => {
    const { archive, served, installDir, prefixDir, env } = await setup(true);
    try {
      const result = await run("sh", [INSTALL_SH, "--enroll", "https://x.test", "sfe_t"], env);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(`checksum mismatch for ${archive}`);
      expect(result.stdout).not.toContain("checksum verified");
      expect(existsSync(installDir)).toBe(false);
      expect(existsSync(prefixDir)).toBe(false);
      expect(existsSync(env.FACTORY_TEST_LOG)).toBe(false);
    } finally {
      served.server.close();
    }
  });

  it("fails closed when SHA256SUMS has no line for the archive", async () => {
    const { served, prefixDir, env } = await setup();
    try {
      const result = await run("sh", [INSTALL_SH, "--version", "9.9.8"], env);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("could not download");
      expect(existsSync(prefixDir)).toBe(false);
    } finally {
      served.server.close();
    }
  });

  it("refuses plain HTTP to anything but this machine", async () => {
    const result = await run("sh", [INSTALL_SH], {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      FACTORY_VERSION: VERSION,
      FACTORY_RELEASE_BASE_URL: "http://releases.example.test",
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("must use https");
  });

  it("parses cleanly and rejects unknown arguments", async () => {
    expect(spawnSync("sh", ["-n", INSTALL_SH]).status).toBe(0);
    const result = await run("sh", [INSTALL_SH, "--bogus"], { PATH: process.env.PATH ?? "" });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("unknown argument: --bogus");
  });
});

const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0;

describe.skipIf(!pwsh)("install.ps1", () => {
  it("installs the verified Windows archive and fails closed on a bad checksum", async () => {
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const target: Target = `windows-${arch}`;
    const releases = join(dir, "releases");
    const out = join(releases, `v${VERSION}`);
    const archive = await syntheticRelease(target, out);
    const sums = await checksums(out, [archive]);
    const served = await serve(releases);
    const prefixDir = join(dir, "Agentrail");
    // Windows PowerShell needs SystemRoot and friends, so keep the rest of the environment.
    const env = {
      ...(process.env as Record<string, string>),
      HOME: dir,
      FACTORY_VERSION: VERSION,
      FACTORY_RELEASE_BASE_URL: served.url,
      FACTORY_PREFIX_DIR: prefixDir,
    };
    const install = () => run("pwsh", ["-NoProfile", "-NonInteractive", "-File", INSTALL_PS1], env);
    try {
      writeFileSync(
        join(out, "SHA256SUMS"),
        sums.replace(/^[0-9a-f]/, (c) => (c === "0" ? "1" : "0")),
      );
      const tampered = await install();
      expect(tampered.code).not.toBe(0);
      expect(`${tampered.stdout}${tampered.stderr}`).toContain("checksum mismatch");
      expect(existsSync(join(prefixDir, "current"))).toBe(false);

      writeFileSync(join(out, "SHA256SUMS"), sums);
      const result = await install();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("checksum verified");
      for (const binary of ["factory.exe", "factory-net.exe"])
        expect(existsSync(join(prefixDir, "current/bin", binary))).toBe(true);
      expect(existsSync(join(prefixDir, "current/share/factory/web/index.html"))).toBe(true);
    } finally {
      served.server.close();
    }
  }, 30_000);
});

/** SHA256SUMS for all eight targets with distinct, recognisable hashes. */
function allSums(version = VERSION): string {
  return TARGETS.map((target, i) => {
    const ext = target.startsWith("windows-") ? "zip" : "tar.gz";
    return `${i.toString(16).repeat(64)}  factory-${version}-${target}.${ext}`;
  }).join("\n");
}
const hashOf = (target: Target) => TARGETS.indexOf(target).toString(16).repeat(64);

describe("SHA256SUMS", () => {
  it("parses sha256sum output and rejects malformed or duplicate lines", () => {
    const sums = parseSha256Sums(`${"A".repeat(64)}  a.tar.gz\r\n${"b".repeat(64)} *b.zip\n\n`);
    expect([...sums]).toEqual([
      ["a.tar.gz", "a".repeat(64)],
      ["b.zip", "b".repeat(64)],
    ]);
    expect(() => parseSha256Sums("abc  a.tar.gz")).toThrow("malformed");
    expect(() => parseSha256Sums(`${"a".repeat(64)}  ../a.tar.gz`)).toThrow("malformed");
    expect(() => parseSha256Sums(`${"a".repeat(64)}  a\n${"b".repeat(64)}  a`)).toThrow("twice");
  });

  it("finds each target's archive at its tagged download URL", () => {
    const sums = parseSha256Sums(allSums());
    expect(releaseAsset(sums, VERSION, "linux-arm64-musl", "https://mirror.test/dl/")).toEqual({
      target: "linux-arm64-musl",
      archive: `factory-${VERSION}-linux-arm64-musl.tar.gz`,
      directory: `factory-${VERSION}-linux-arm64-musl`,
      url: `https://mirror.test/dl/v${VERSION}/factory-${VERSION}-linux-arm64-musl.tar.gz`,
      sha256: hashOf("linux-arm64-musl"),
    });
    expect(() => releaseAsset(sums, "9.9.8", "linux-x64")).toThrow("no entry");
    expect(() => releaseAsset(sums, "v9.9.9", "linux-x64")).toThrow("invalid release version");
  });
});

describe("homebrew formula", () => {
  const formula = homebrewFormula({ version: VERSION, sums: parseSha256Sums(allSums()) });

  it("pins the Darwin and glibc Linux archives by architecture", () => {
    const base = "https://github.com/agentrail-co/software-factory/releases/download";
    const block = (os: string, arm: Target, intel: Target) =>
      [
        `  ${os} do`,
        "    on_arm do",
        `      url "${base}/v${VERSION}/factory-${VERSION}-${arm}.tar.gz"`,
        `      sha256 "${hashOf(arm)}"`,
        "    end",
        "    on_intel do",
        `      url "${base}/v${VERSION}/factory-${VERSION}-${intel}.tar.gz"`,
        `      sha256 "${hashOf(intel)}"`,
        "    end",
        "  end",
      ].join("\n");
    expect(formula).toContain("class Factory < Formula");
    expect(formula).toContain(`  version "${VERSION}"`);
    expect(formula).toContain(block("on_macos", "darwin-arm64", "darwin-x64"));
    expect(formula).toContain(block("on_linux", "linux-arm64", "linux-x64"));
    expect(formula).not.toMatch(/musl|windows/);
    expect(formula).toContain('bin.install "bin/factory", "bin/factory-net"');
    expect(formula).toContain('share.install "share/factory"');
  });

  it.skipIf(spawnSync("ruby", ["--version"]).status !== 0)("is valid Ruby", () => {
    const file = join(dir, "factory.rb");
    writeFileSync(file, formula);
    const check = spawnSync("ruby", ["-c", file], { encoding: "utf8" });
    expect(check.stdout.trim()).toBe("Syntax OK");
  });

  it("refuses incomplete checksums", () => {
    const sums = parseSha256Sums(allSums().replace(/^.*darwin-x64.*$/m, ""));
    expect(() => homebrewFormula({ version: VERSION, sums })).toThrow(
      `SHA256SUMS has no entry for factory-${VERSION}-darwin-x64.tar.gz`,
    );
  });
});

describe("winget manifests", () => {
  const manifests = wingetManifests({ version: VERSION, sums: parseSha256Sums(allSums()) });
  const parse = (name: string) =>
    Bun.YAML.parse(manifests[`${PACKAGE_IDENTIFIER}${name}`] ?? "") as Record<string, unknown>;

  it("writes the version, installer and default-locale manifests", () => {
    expect(Object.keys(manifests)).toEqual([
      "Agentrail.Factory.yaml",
      "Agentrail.Factory.installer.yaml",
      "Agentrail.Factory.locale.en-US.yaml",
    ]);
    const common = {
      PackageIdentifier: PACKAGE_IDENTIFIER,
      PackageVersion: VERSION,
      ManifestVersion: MANIFEST_VERSION,
    };
    expect(parse(".yaml")).toEqual({ ...common, DefaultLocale: "en-US", ManifestType: "version" });
    expect(parse(".locale.en-US.yaml")).toMatchObject({
      ...common,
      PackageLocale: "en-US",
      Publisher: "Agentrail",
      PackageName: "Agentrail Factory",
      License: "Apache-2.0",
      ManifestType: "defaultLocale",
    });
    for (const [name, text] of Object.entries(manifests))
      expect(text.split("\n")[0], name).toMatch(
        /^# yaml-language-server: \$schema=https:\/\/aka\.ms\/winget-manifest\.\w+\.1\.6\.0\.schema\.json$/,
      );
  });

  it("installs both Windows archives as portable ZIPs", () => {
    const installer = parse(".installer.yaml");
    expect(installer).toMatchObject({ ...{ InstallerType: "zip", ManifestType: "installer" } });
    expect(installer.Commands).toEqual(["factory", "factory-net"]);
    const base = "https://github.com/agentrail-co/software-factory/releases/download";
    expect(installer.Installers).toEqual(
      (["x64", "arm64"] as const).map((arch) => {
        const directory = `factory-${VERSION}-windows-${arch}`;
        return {
          Architecture: arch,
          InstallerUrl: `${base}/v${VERSION}/${directory}.zip`,
          InstallerSha256: hashOf(`windows-${arch}`).toUpperCase(),
          NestedInstallerType: "portable",
          NestedInstallerFiles: [
            { RelativeFilePath: `${directory}\\bin\\factory.exe`, PortableCommandAlias: "factory" },
            {
              RelativeFilePath: `${directory}\\bin\\factory-net.exe`,
              PortableCommandAlias: "factory-net",
            },
          ],
        };
      }),
    );
  });
});

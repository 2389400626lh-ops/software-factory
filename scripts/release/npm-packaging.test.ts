import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeTarGz, writeZipArchive } from "./build.ts";
import { hostTarget, layout, ROOT, type Target, version } from "./layout.ts";

const matrix = [
  ["darwin-arm64", "darwin", "arm64", undefined, "agentrail-factory-darwin-arm64"],
  ["darwin-x64", "darwin", "x64", undefined, "agentrail-factory-darwin-x64"],
  ["linux-x64", "linux", "x64", "glibc", "agentrail-factory-linux-x64-gnu"],
  ["linux-arm64", "linux", "arm64", "glibc", "agentrail-factory-linux-arm64-gnu"],
  ["linux-x64-musl", "linux", "x64", "musl", "agentrail-factory-linux-x64-musl"],
  ["linux-arm64-musl", "linux", "arm64", "musl", "agentrail-factory-linux-arm64-musl"],
  ["windows-x64", "win32", "x64", undefined, "agentrail-factory-win32-x64"],
  ["windows-arm64", "win32", "arm64", undefined, "agentrail-factory-win32-arm64"],
] as const;

const meta = "agentrail-factory";
const bin = "bin/factory.mjs";
const launcher = join(ROOT, "packages/npm-dist", meta, bin);
const stageScript = join(import.meta.dirname, "npm-stage.ts");
const publishScript = join(import.meta.dirname, "npm-publish.ts");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-npm-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function fixture(release: string, target: Target) {
  const paths = layout(target);
  const root = join(dir, "archive-input");
  const prefix = join(root, paths.directory);
  const files = {
    [paths.factory]:
      "#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\nprocess.exit(37);\n",
    [paths.factoryNet]: "stub helper",
    [`${paths.web}/index.html`]: "<!doctype html>",
    [`${paths.gateway}/Dockerfile`]: "FROM scratch\n",
    LICENSE: "Apache-2.0",
    NOTICE: "notice",
    "THIRD_PARTY.md": "third party",
    "share/factory/DEPENDENCY_NOTICES.txt": "bundle",
    [`${paths.web}/THIRD_PARTY_WEB.md`]: "web",
    "README.md": "# Release",
  };
  for (const [file, content] of Object.entries(files)) {
    const path = join(prefix, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  const archive = join(release, paths.archive);
  if (paths.archiveFormat === "zip") writeZipArchive(root, paths.directory, archive, 0);
  else await writeTarGz(root, paths.directory, archive, 0);
}

function runScript(script: string, ...args: string[]) {
  return execFileSync(process.execPath, [script, ...args], { encoding: "utf8" });
}

function manifest(out: string, name: string) {
  return JSON.parse(readFileSync(join(out, name, "package.json"), "utf8"));
}

it("resolves all eight optional packages and explains unsupported hosts", async () => {
  const { resolvePlatformPackage } = (await import(pathToFileURL(launcher).href)) as {
    resolvePlatformPackage(platform: string, arch: string, isMusl: boolean): string;
  };
  for (const [, os, arch, libc, name] of matrix)
    expect(resolvePlatformPackage(os, arch, libc === "musl")).toBe(name);
  expect(() => resolvePlatformPackage("freebsd", "x64", false)).toThrow(
    /freebsd-x64.*https:\/\/get\.agentrail\.co/,
  );
  expect(() => resolvePlatformPackage("linux", "riscv64", false)).toThrow(
    /linux-riscv64.*https:\/\/get\.agentrail\.co/,
  );
});

it("stages every archive and validates all manifests before reporting publish order", async () => {
  const release = join(dir, "release");
  const out = join(dir, "npm packages");
  mkdirSync(release);
  for (const [target] of matrix) await fixture(release, target);
  runScript(stageScript, "--from", release, "--out", out);
  const deps = Object.fromEntries(matrix.map(([, , , , name]) => [name, version]));

  for (const [target, os, arch, libc, name] of matrix) {
    const paths = layout(target);
    const pkg = manifest(out, name);
    expect(pkg).toMatchObject({ name, version, license: "Apache-2.0", os: [os], cpu: [arch] });
    expect(pkg.libc).toEqual(libc ? [libc] : undefined);
    expect(pkg.scripts).toBeUndefined();
    expect(pkg.bin).toBeUndefined();
    expect(pkg.optionalDependencies).toBeUndefined();
    for (const file of ["LICENSE", "NOTICE", "THIRD_PARTY.md", "README.md"])
      expect(statSync(join(out, name, file)).isFile()).toBe(true);
    expect(readFileSync(join(out, name, paths.web, "index.html"), "utf8")).toBe("<!doctype html>");
    expect(readFileSync(join(out, name, paths.gateway, "Dockerfile"), "utf8")).toBe(
      "FROM scratch\n",
    );
    for (const executable of [paths.factory, paths.factoryNet]) {
      const file = statSync(join(out, name, executable));
      expect(file.isFile()).toBe(true);
      if (process.platform !== "win32") expect(file.mode & 0o777).toBe(0o755);
    }
  }

  const pkg = manifest(out, meta);
  expect(pkg).toMatchObject({
    name: meta,
    version,
    license: "Apache-2.0",
  });
  expect(pkg.bin).toEqual({ factory: "./bin/factory.mjs" });
  expect(pkg.optionalDependencies).toEqual(deps);
  expect(pkg.scripts).toBeUndefined();

  const args = [
    "--from",
    out,
    "--dry-run",
    "--tag",
    "preview",
    "--provenance",
    "--registry",
    "https://registry.example.test/",
  ];
  const lines = runScript(publishScript, ...args)
    .trim()
    .split("\n");
  expect(lines).toEqual(
    [...Object.keys(deps), meta].map(
      (name) =>
        `[dry-run] npm publish ${name}@${version} --tag preview --provenance --registry https://registry.example.test/`,
    ),
  );

  // A stale launcher must never overwrite commands owned by another package.
  const wrapper = join(out, meta, "package.json");
  writeFileSync(
    wrapper,
    JSON.stringify({ ...pkg, bin: { ...pkg.bin, agentrail: "./bin/factory.mjs" } }),
  );
  const collision = spawnSync(process.execPath, [publishScript, ...args], { encoding: "utf8" });
  expect(collision.status).toBe(1);
  expect(collision.stdout).toBe("");
  expect(collision.stderr).toContain("only the factory command");
  writeFileSync(wrapper, JSON.stringify(pkg));

  const badName = matrix[7][4];
  const badPath = join(out, badName, "package.json");
  writeFileSync(badPath, JSON.stringify({ ...manifest(out, badName), version: "0.0.0-invalid" }));
  for (const failure of ["version", "missing"]) {
    if (failure === "missing") rmSync(badPath);
    const result = spawnSync(process.execPath, [publishScript, ...args], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(badName);
  }
});

it.skipIf(process.platform === "win32")(
  "packs a selected target and runs only the factory command with lifecycle scripts disabled",
  async () => {
    const target = hostTarget();
    const platform = matrix.find(([entry]) => entry === target)?.[4];
    if (!platform) throw new Error(`missing test platform: ${target}`);
    const release = join(dir, "release");
    const out = join(dir, "npm");
    mkdirSync(release);
    await fixture(release, target);
    runScript(stageScript, "--from", release, "--out", out, "--targets", target);
    expect(Object.keys(manifest(out, meta).optionalDependencies)).toHaveLength(8);

    const tarballs = [platform, meta].map((name) => {
      const [packed] = JSON.parse(
        execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--json", join(out, name)], {
          cwd: dir,
          encoding: "utf8",
        }),
      ) as [{ filename: string; files: Array<{ path: string; mode: number }> }];
      const files = new Map(packed.files.map(({ path, mode }) => [path, mode]));
      const layoutPaths = layout(target);
      const expected =
        name === meta
          ? [bin, "LICENSE", "README.md"]
          : [
              layoutPaths.factory,
              layoutPaths.factoryNet,
              `${layoutPaths.web}/index.html`,
              `${layoutPaths.gateway}/Dockerfile`,
              "LICENSE",
              "NOTICE",
              "THIRD_PARTY.md",
              "share/factory/DEPENDENCY_NOTICES.txt",
              `${layoutPaths.web}/THIRD_PARTY_WEB.md`,
              "README.md",
            ];
      for (const file of [...expected, "package.json"]) expect(files.has(file)).toBe(true);
      for (const executable of name === meta
        ? [bin]
        : [layoutPaths.factory, layoutPaths.factoryNet])
        expect(files.get(executable)).toBe(0o755);
      return join(dir, packed.filename);
    });

    const project = join(dir, "consumer");
    mkdirSync(project);
    writeFileSync(join(project, "package.json"), '{"name":"test-consumer","private":true}');
    execFileSync(
      "npm",
      [
        "install",
        "--offline",
        "--include=optional",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        ...tarballs,
      ],
      { cwd: project, encoding: "utf8" },
    );

    const args = ["runner", "two words", "--", "literal&"];
    expect(existsSync(join(project, "node_modules/.bin/agentrail"))).toBe(false);
    const linked = spawnSync(join(project, "node_modules/.bin", "factory"), args, {
      encoding: "utf8",
    });
    expect(linked.stderr).toBe("");
    expect(linked.status).toBe(37);
    expect(JSON.parse(linked.stdout)).toEqual(args);
    const installedLauncher = join(project, "node_modules", meta, bin);
    const result = spawnSync(process.execPath, [installedLauncher, ...args], { encoding: "utf8" });
    expect(result.status).toBe(37);
    expect(JSON.parse(result.stdout)).toEqual(args);

    const native = join(project, "node_modules", platform, layout(target).factory);
    writeFileSync(
      native,
      "#!/usr/bin/env node\nconsole.log('ready');\nsetTimeout(() => process.exit(99), 5000);\n",
    );
    chmodSync(native, 0o755);
    for (const [signal, code] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const) {
      const child = spawn(process.execPath, [installedLauncher], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      const closed = once(child, "close");
      try {
        await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });
        expect(child.kill(signal)).toBe(true);
        expect(await closed).toEqual([code, null]);
      } finally {
        child.kill();
      }
    }

    rmSync(join(project, "node_modules", platform), { recursive: true });
    const missing = spawnSync(process.execPath, [installedLauncher], { encoding: "utf8" });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(platform);
    expect(missing.stderr).toContain("--include=optional");
    expect(missing.stderr).toContain("https://get.agentrail.co");
  },
  30_000,
);

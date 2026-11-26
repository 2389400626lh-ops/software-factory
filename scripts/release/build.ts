import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  createReadStream,
  createWriteStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { createGzip } from "node:zlib";
import {
  archiveEntries,
  DEFAULT_OUT,
  layout,
  ROOT,
  selectTargets,
  type Target,
  version,
} from "./layout.ts";

const GO_MODULE = join(ROOT, "go/factory-net");
const WEB_APP = join(ROOT, "apps/web");

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  execFileSync(command, args, { cwd, env, stdio: "inherit" });
}

/**
 * The gateway image's build inputs, relative to the factory-net module: what
 * `Dockerfile.gateway` copies. Every non-test Go file of the two packages it builds, so a file
 * added there ships without editing a list; nothing else in those directories does.
 */
export function gatewayInputs(source: string): string[] {
  const goFiles = (dir: string) =>
    readdirSync(join(source, dir))
      .filter((f) => f.endsWith(".go") && !f.endsWith("_test.go"))
      .map((f) => `${dir}/${f}`);
  return [
    "Dockerfile.gateway",
    "go.mod",
    ...goFiles("cmd/egress-image"),
    ...goFiles("internal/gateway"),
  ].sort();
}

/** A release ships only tracked files: refuse a gateway input git doesn't know. */
function assertTracked(source: string, files: readonly string[]) {
  const tracked = new Set(
    execFileSync("git", ["ls-files", "-z", "--", ...files], { cwd: source, encoding: "utf8" })
      .split("\0")
      .filter(Boolean),
  );
  const untracked = files.filter((f) => !tracked.has(f));
  if (untracked.length > 0)
    throw new Error(`release: gateway inputs not tracked by git: ${untracked.join(", ")}`);
}

export function copyGateway(source: string, context: string) {
  for (const file of gatewayInputs(source)) {
    const dest = join(context, file === "Dockerfile.gateway" ? "Dockerfile" : file);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(source, file), dest);
  }
}

function buildTarget(stage: string, target: Target) {
  const paths = layout(target);
  const prefix = join(stage, paths.directory);
  const binary = join(prefix, paths.factory);
  const net = join(prefix, paths.factoryNet);
  const [os, arch] = target.split("-");
  mkdirSync(dirname(binary), { recursive: true });
  run(
    "go",
    [
      "build",
      "-trimpath",
      "-ldflags",
      `-X main.version=${version}`,
      "-o",
      net,
      "./cmd/factory-net",
    ],
    GO_MODULE,
    { ...process.env, CGO_ENABLED: "0", GOOS: os, GOARCH: arch === "x64" ? "amd64" : arch },
  );
  run(
    "bun",
    [
      "build",
      "--compile",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      `--target=bun-${target}`,
      "packages/cli/src/bin.ts",
      "--outfile",
      binary,
    ],
    ROOT,
  );
  if (os === "darwin") {
    for (const executable of [binary, net])
      run("codesign", ["--force", "--sign", "-", executable], ROOT);
  }
  cpSync(join(WEB_APP, "dist"), join(prefix, paths.web), { recursive: true });
  assertTracked(GO_MODULE, gatewayInputs(GO_MODULE));
  copyGateway(GO_MODULE, join(prefix, paths.gateway));
  for (const file of ["LICENSE", "NOTICE", "THIRD_PARTY.md", "README.md", "CHANGELOG.md"])
    cpSync(join(ROOT, file), join(prefix, file));
}

async function archive(stage: string, target: Target, epoch: number) {
  const paths = layout(target);
  const entries = archiveEntries(stage, paths.directory);
  for (const entry of entries) {
    const path = join(stage, entry);
    const executable = lstatSync(path).isDirectory() || entry.startsWith(`${paths.directory}/bin/`);
    chmodSync(path, executable ? 0o755 : 0o644);
    utimesSync(path, epoch, epoch);
  }
  const manifest = join(stage, "entries");
  writeFileSync(manifest, `${entries.join("\0")}\0`);
  const tar = join(stage, "archive.tar");
  const bsd = execFileSync("tar", ["--version"], { encoding: "utf8" }).startsWith("bsdtar");
  const owners = bsd
    ? [
        "--uid",
        "0",
        "--gid",
        "0",
        "--uname",
        "root",
        "--gname",
        "root",
        "--no-xattrs",
        "--no-acls",
        "--no-fflags",
        "--no-mac-metadata",
      ]
    : ["--owner=root:0", "--group=root:0"];
  run(
    "tar",
    ["-cf", tar, "--format", "ustar", ...owners, "--no-recursion", "--null", "-T", manifest],
    stage,
  );
  const output = join(stage, paths.archive);
  await pipeline(createReadStream(tar), createGzip({ level: 9 }), createWriteStream(output));
  rmSync(tar);
  rmSync(join(stage, paths.directory), { recursive: true });
}

async function checksum(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function main() {
  const { values } = parseArgs({
    options: { all: { type: "boolean" }, targets: { type: "string" }, out: { type: "string" } },
  });
  const targets = selectTargets(values.all ?? false, values.targets);
  if (process.platform !== "darwin" && targets.some((target) => target.startsWith("darwin-")))
    throw new Error("Darwin release binaries must be built on macOS so they can be ad-hoc signed");
  const date =
    process.env.SOURCE_DATE_EPOCH ??
    execFileSync("git", ["log", "-1", "--format=%ct"], { cwd: ROOT, encoding: "utf8" }).trim();
  const epoch = Number(date);
  if (!/^\d+$/.test(date) || !Number.isSafeInteger(epoch))
    throw new Error(`invalid SOURCE_DATE_EPOCH: ${date}`);
  const out = values.out === undefined ? DEFAULT_OUT : resolve(values.out);
  mkdirSync(out, { recursive: true });
  const stage = mkdtempSync(join(out, ".stage-"));
  try {
    run("bunx", ["vite", "build"], WEB_APP);
    const archives: string[] = [];
    for (const target of targets) {
      console.log(`release: building ${target}`);
      buildTarget(stage, target);
      const paths = layout(target);
      if (archives.length === 0) {
        // Build from the same minimal context that ships, after Go has resolved its toolchain.
        run(
          "go",
          ["build", "-trimpath", "-o", join(stage, "egress-image"), "./cmd/egress-image"],
          join(stage, paths.directory, paths.gateway),
          { ...process.env, CGO_ENABLED: "0", GOPROXY: "off", GOWORK: "off" },
        );
      }
      await archive(stage, target, epoch);
      archives.push(paths.archive);
    }
    const sums: string[] = [];
    for (const name of archives.sort()) sums.push(`${await checksum(join(stage, name))}  ${name}`);
    writeFileSync(join(stage, "SHA256SUMS"), `${sums.join("\n")}\n`);
    for (const name of [...archives, "SHA256SUMS"]) renameSync(join(stage, name), join(out, name));
    console.log(`release: wrote ${archives.length} archive(s) and SHA256SUMS in ${out}`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();

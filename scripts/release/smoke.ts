import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { gatewayInputs } from "./build.ts";
import {
  DEFAULT_OUT,
  hostTarget,
  layout,
  ROOT,
  type Target,
  type TargetLayout,
  version,
} from "./layout.ts";
import { extractZip, readZip } from "./zip.ts";

const CHECKS = join(import.meta.dirname, "check-install.sh");
const CHECKS_WINDOWS = join(import.meta.dirname, "check-install.ps1");
// Bookworm slim's linux/arm64 image manifest.
const DEBIAN =
  "debian:bookworm-slim@sha256:2c7d65beae867ab7d97e2dac88cd42dc17224fe1bc8e763c350bc2ce34962a1f";
// Alpine 3.22's multi-arch image index; `--platform` picks the musl architecture.
const ALPINE =
  "alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f";
// Docker Desktop shares /tmp, not every per-user temporary directory.
const TEMP = process.platform === "win32" ? tmpdir() : "/tmp";
const TAG = "sf-p1-f12-gateway:smoke";

function docker(...args: string[]) {
  execFileSync("docker", args, { stdio: "inherit" });
}

function checkGateway(context: string) {
  const hasTag = () =>
    spawnSync("docker", ["image", "inspect", TAG], { stdio: "ignore" }).status === 0;
  if (hasTag())
    throw new Error(`remove the existing smoke image ${TAG} before running the smoke test`);
  try {
    docker("build", "--no-cache", "-t", TAG, context);
  } finally {
    if (hasTag()) docker("image", "rm", TAG);
  }
}

/** Run check-install.sh on an extracted Linux archive inside a clean container. */
function checkLinuxContainer(archive: string, target: Target, image: string, install: string) {
  const linux = layout(target);
  const root = realpathSync(mkdtempSync(join(TEMP, "sf-p1-f12-linux-")));
  try {
    cpSync(join(ROOT, "examples"), join(root, "examples"), { recursive: true });
    cpSync(CHECKS, join(root, "check-install.sh"));
    docker(
      "run",
      "--rm",
      "--name",
      `sf-p1-f12-${target}-${process.pid}`,
      "--platform",
      `linux/${linux.goarch}`,
      "--mount",
      `type=bind,source=${root},target=/smoke`,
      "--mount",
      `type=bind,source=${archive},target=/release.tar.gz,readonly`,
      "--workdir",
      "/smoke",
      image,
      "sh",
      "-ec",
      `${install} > /tmp/smoke-install.log 2>&1 || { cat /tmp/smoke-install.log >&2; exit 1; }
       tar -xzf /release.tar.gz
       exec env -i PATH=/usr/bin:/bin bash ./check-install.sh "$@"`,
      "sh",
      linux.directory,
      version,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function checkLinuxArm64(archive: string) {
  checkLinuxContainer(
    archive,
    "linux-arm64",
    DEBIAN,
    "apt-get -qq update && apt-get -qq install -y --no-install-recommends git curl jq",
  );
}

/** Bun's musl builds link libstdc++ and libgcc, which Alpine leaves out of its base image. */
export function checkLinuxMusl(archive: string, target: "linux-x64-musl" | "linux-arm64-musl") {
  checkLinuxContainer(
    archive,
    target,
    ALPINE,
    "apk add --no-cache bash coreutils curl git jq libgcc libstdc++",
  );
}

/** The musl archive Docker can run natively on this host's architecture. */
export function muslTarget(arch: string = process.arch): "linux-x64-musl" | "linux-arm64-musl" {
  return arch === "arm64" ? "linux-arm64-musl" : "linux-x64-musl";
}

/** Archive member paths without trailing slashes, for `.tar.gz` and `.zip` alike. */
export function archiveListing(archive: string): string[] {
  if (archive.endsWith(".zip")) return readZip(archive).map((entry) => entry.name);
  // GNU tar escapes UTF-8 bytes as octal in the C locale, including on Git for Windows.
  // bsdtar does not support --quoting-style.
  const gnu = execFileSync("tar", ["--version"], { encoding: "utf8" }).includes("GNU tar");
  const flags = gnu ? ["--quoting-style=literal"] : [];
  return execFileSync("tar", [...flags, "-tzf", basename(archive)], {
    cwd: dirname(archive),
    encoding: "utf8",
  })
    .trimEnd()
    .split(/\r?\n/)
    .map((entry) => entry.replace(/\/$/, ""));
}

export function extractArchive(archive: string, destination: string) {
  if (archive.endsWith(".zip")) extractZip(archive, destination);
  else
    execFileSync("tar", ["-xzf", basename(archive), "-C", resolve(destination)], {
      cwd: dirname(archive),
      stdio: "inherit",
    });
}

/** Check the release layout against the web assets from the same build. */
export function checkInventory(
  archive: string,
  root: string,
  host: TargetLayout,
  builtAssets = join(ROOT, "apps/web/dist/assets"),
) {
  // Vite's hashed output: code-split chunks, stylesheets, and the bundled brand fonts
  const assets = readdirSync(builtAssets, { withFileTypes: true }).map((entry) => {
    assert(
      entry.isFile() && /^[A-Za-z0-9._-]+-[A-Za-z0-9_-]{6,}\.(js|css|woff2?)$/.test(entry.name),
      `unexpected built web asset: ${entry.name}`,
    );
    return `${host.web}/assets/${entry.name}`;
  });
  const index = readFileSync(join(root, host.directory, host.web, "index.html"), "utf8");
  for (const extension of ["js", "css"]) {
    const match = index.match(new RegExp(`"/(assets/index-[A-Za-z0-9_-]+\\.${extension})"`));
    assert(match?.[1], `missing ${extension} asset in index.html`);
    assert(assets.includes(`${host.web}/${match[1]}`), `missing built web asset: ${match[1]}`);
  }
  const files = [
    "CHANGELOG.md",
    "LICENSE",
    "NOTICE",
    "README.md",
    "THIRD_PARTY.md",
    "share/factory/DEPENDENCY_NOTICES.txt",
    `${host.web}/THIRD_PARTY_WEB.md`,
    host.factory,
    host.factoryNet,
    `${host.web}/index.html`,
    // Vite copies apps/web/public as it is: the favicons, app icons, service worker, manifest.
    ...readdirSync(join(ROOT, "apps/web/public"), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        join(host.web, entry.parentPath.slice(join(ROOT, "apps/web/public").length), entry.name),
      ),
    ...assets,
    ...gatewayInputs(join(ROOT, "go/factory-net")).map(
      (f) => `${host.gateway}/${f === "Dockerfile.gateway" ? "Dockerfile" : f}`,
    ),
  ];
  const expected = new Set<string>();
  for (const file of files) {
    let path = join(host.directory, file);
    while (path !== ".") {
      // Archive members use forward slashes on every host.
      expected.add(path.split(sep).join("/"));
      path = dirname(path);
    }
  }
  const format = archive.endsWith(".zip") ? "zip" : "tar.gz";
  assert.equal(format, host.archiveFormat, `expected a ${host.archiveFormat} archive: ${archive}`);
  const actual = archiveListing(archive);
  assert.deepEqual(actual.sort(), [...expected].sort());
  if (format === "zip") {
    for (const entry of readZip(archive)) {
      const executable = entry.directory || entry.name.startsWith(`${host.directory}/bin/`);
      assert.equal(entry.mode, executable ? 0o755 : 0o644, `unexpected mode for ${entry.name}`);
    }
  }
  for (const asset of assets) {
    assert(
      lstatSync(join(root, host.directory, asset)).isFile(),
      `expected web asset file: ${asset}`,
    );
  }
}

function main(archive: string) {
  const host = layout(hostTarget());
  const root = realpathSync.native(mkdtempSync(join(TEMP, "sf-p1-f12-smoke-")));
  try {
    extractArchive(archive, root);
    checkInventory(archive, root, host);
    const share = join(root, host.directory, "share/factory");
    const licenses = readFileSync(join(share, "DEPENDENCY_NOTICES.txt"), "utf8");
    for (const marker of [
      "===== Bun ",
      "===== CEL / cel-go.LICENSE",
      "===== ajv@",
      "===== tailscale.com@",
    ]) {
      assert(licenses.includes(marker), `missing dependency notices for ${marker}`);
    }
    const webLicenses = readFileSync(join(share, "web/THIRD_PARTY_WEB.md"), "utf8");
    assert.match(webLicenses, /## react - /);
    assert.match(webLicenses, /OFL-1.1/);
    cpSync(join(ROOT, "examples"), join(root, "examples"), { recursive: true });
    if (!existsSync(join(root, host.directory, host.factory)))
      throw new Error(`expected ${host.factory} under ${host.directory} in ${archive}`);
    console.log(`smoke: checking ${host.directory} from ${root}`);
    if (host.os === "windows") {
      execFileSync(
        "pwsh",
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-File",
          CHECKS_WINDOWS,
          "-Directory",
          host.directory,
          "-Version",
          version,
        ],
        { cwd: root, stdio: "inherit" },
      );
    } else {
      execFileSync("bash", [CHECKS, host.directory, version], {
        cwd: root,
        env: { PATH: process.env.PATH, LANG: "C" },
        stdio: "inherit",
      });
    }
    // Windows runners run Windows containers; the gateway and Linux checks need Linux ones.
    const dockerAvailable =
      host.os !== "windows" &&
      process.env.FACTORY_SMOKE_SKIP_DOCKER !== "1" &&
      spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
        stdio: "ignore",
        timeout: 10_000,
      }).status === 0;
    if (!dockerAvailable) {
      console.log("smoke: skipping Docker checks (disabled or daemon unavailable)");
      return;
    }
    checkGateway(join(root, host.directory, host.gateway));
    const linux = join(dirname(archive), layout("linux-arm64").archive);
    if (existsSync(linux)) checkLinuxArm64(linux);
    else console.log("smoke: skipping Docker linux-arm64 run (archive was not built)");
    const musl = muslTarget();
    const alpine = join(dirname(archive), layout(musl).archive);
    if (existsSync(alpine)) checkLinuxMusl(alpine, musl);
    else console.log(`smoke: skipping Docker ${musl} run on Alpine (archive was not built)`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [archive, ...extra] = process.argv.slice(2);
  if (extra.length > 0)
    throw new Error("usage: bun scripts/release/smoke.ts [archive.tar.gz|archive.zip]");
  main(archive === undefined ? join(DEFAULT_OUT, layout(hostTarget()).archive) : resolve(archive));
}

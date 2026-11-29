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
import { dirname, join, resolve } from "node:path";
import { gatewayInputs } from "./build.ts";
import { DEFAULT_OUT, hostTarget, layout, ROOT, version } from "./layout.ts";

const CHECKS = join(import.meta.dirname, "check-install.sh");
// Bookworm slim's linux/arm64 image manifest.
const DEBIAN =
  "debian:bookworm-slim@sha256:2c7d65beae867ab7d97e2dac88cd42dc17224fe1bc8e763c350bc2ce34962a1f";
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

function checkLinuxArm64(archive: string) {
  const linux = layout("linux-arm64");
  const root = realpathSync(mkdtempSync("/tmp/sf-p1-f12-linux-"));
  try {
    cpSync(join(ROOT, "examples"), join(root, "examples"), { recursive: true });
    cpSync(CHECKS, join(root, "check-install.sh"));
    docker(
      "run",
      "--rm",
      "--name",
      `sf-p1-f12-linux-arm64-${process.pid}`,
      "--platform",
      "linux/arm64",
      "--mount",
      `type=bind,source=${root},target=/smoke`,
      "--mount",
      `type=bind,source=${archive},target=/release.tar.gz,readonly`,
      "--workdir",
      "/smoke",
      DEBIAN,
      "sh",
      "-ec",
      `apt-get -qq update
       apt-get -qq install -y --no-install-recommends git curl jq > /tmp/smoke-apt.log ||
         { cat /tmp/smoke-apt.log >&2; exit 1; }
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

/** Check the release layout against the web assets from the same build. */
export function checkInventory(
  archive: string,
  root: string,
  host: ReturnType<typeof layout>,
  builtAssets = join(ROOT, "apps/web/dist/assets"),
) {
  const assets = readdirSync(builtAssets, { withFileTypes: true }).map((entry) => {
    assert(
      entry.isFile() && /^[A-Za-z0-9._-]+-[A-Za-z0-9_-]{6,}\.(js|css)$/.test(entry.name),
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
    host.factory,
    host.factoryNet,
    `${host.web}/index.html`,
    // Vite copies apps/web/public as it is: the favicon, the service worker, the manifest.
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
      expected.add(path);
      path = dirname(path);
    }
  }
  const actual = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" })
    .trimEnd()
    .split("\n")
    .map((entry) => entry.replace(/\/$/, ""));
  assert.deepEqual(actual.sort(), [...expected].sort());
  for (const asset of assets) {
    assert(
      lstatSync(join(root, host.directory, asset)).isFile(),
      `expected web asset file: ${asset}`,
    );
  }
}

function main(archive: string) {
  const host = layout(hostTarget());
  const root = realpathSync(mkdtempSync("/tmp/sf-p1-f12-smoke-"));
  try {
    execFileSync("tar", ["-xzf", archive, "-C", root], { stdio: "inherit" });
    checkInventory(archive, root, host);
    cpSync(join(ROOT, "examples"), join(root, "examples"), { recursive: true });
    if (!existsSync(join(root, host.directory, host.factory)))
      throw new Error(`expected ${host.factory} under ${host.directory} in ${archive}`);
    console.log(`smoke: checking ${host.directory} from ${root}`);
    execFileSync("bash", [CHECKS, host.directory, version], {
      cwd: root,
      env: { PATH: process.env.PATH, LANG: "C" },
      stdio: "inherit",
    });
    const dockerAvailable =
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [archive, ...extra] = process.argv.slice(2);
  if (extra.length > 0) throw new Error("usage: bun scripts/release/smoke.ts [archive.tar.gz]");
  main(archive === undefined ? join(DEFAULT_OUT, layout(hostTarget()).archive) : resolve(archive));
}

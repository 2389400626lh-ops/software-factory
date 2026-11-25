/**
 * `bun run --cwd apps/mac build`: the app bundle and a DMG.
 *
 * 1. Builds the web app (apps/web/dist) and the compiled engine (packages/cli/dist/factory).
 * 2. Stages them in shell/resources/, which electrobun.config.ts copies into the bundle.
 * 3. Runs `electrobun build --env=stable`.
 * 4. Without a Developer ID (ELECTROBUN_DEVELOPER_ID unset): unpacks the finished app from
 *    Electrobun's update archive, signs it ad hoc so notifications work (sign-adhoc.ts), and
 *    makes `build/Agentrail Factory.dmg` from it. Electrobun's own self-extracting wrapper and
 *    DMG stay in shell/build and shell/artifacts.
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { electrobun, macDir, repoDir, run, shellDir } from "./hutch.ts";
import { signAdhoc } from "./sign-adhoc.ts";

const APP = "Agentrail Factory";
const ID = "co.agentrail.factory";

run("bun", ["run", "web:build"]);
run("bun", ["run", "--cwd", "packages/cli", "build"]);

const resources = join(shellDir, "resources");
rmSync(resources, { recursive: true, force: true });
mkdirSync(join(resources, "engine"), { recursive: true });
cpSync(join(repoDir, "packages", "cli", "dist", "factory"), join(resources, "engine", "factory"));
cpSync(join(repoDir, "apps", "web", "dist"), join(resources, "web"), { recursive: true });

const code = electrobun(["build", "--env=stable"]);
if (code !== 0) process.exit(code);

const mb = (path: string) => `${(statSync(path).size / 2 ** 20).toFixed(1)} MB`;
const du = (path: string) =>
  `${(Number(spawnSync("du", ["-sk", path], { encoding: "utf8" }).stdout.split("\t")[0]) / 1024).toFixed(1)} MB`;
const artifacts = join(shellDir, "artifacts");
const out = join(macDir, "build");
console.log("\nElectrobun output:");
for (const f of readdirSync(artifacts))
  console.log(`  ${join(artifacts, f)} (${mb(join(artifacts, f))})`);

if (process.env.ELECTROBUN_DEVELOPER_ID) {
  console.log("\nSigned by Electrobun with ELECTROBUN_DEVELOPER_ID; use its DMG above.");
  process.exit(0);
}

const archive = readdirSync(artifacts).find((f) => f.endsWith(".app.tar.zst"));
if (!archive) throw new Error(`no .app.tar.zst in ${artifacts}`);
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "dmg"), { recursive: true });
// macOS tar reads zstd only through an external `zstd`, so decompress here.
const tarball = zstdDecompressSync(readFileSync(join(artifacts, archive)));
const untar = spawnSync("tar", ["-x", "-C", join(out, "dmg")], {
  input: tarball,
  stdio: ["pipe", "inherit", "inherit"],
});
if (untar.status !== 0) throw new Error("tar -x failed");
const app = join(out, "dmg", `${APP}.app`);
if (!existsSync(app)) throw new Error(`${app} not found in ${archive}`);
signAdhoc(app, ID);
symlinkSync("/Applications", join(out, "dmg", "Applications"));
const dmg = join(out, `${APP}.dmg`);
const hdi = spawnSync(
  "hdiutil",
  ["create", "-volname", APP, "-srcfolder", join(out, "dmg"), "-format", "ULMO", "-ov", dmg],
  { stdio: "inherit" },
);
if (hdi.status !== 0) throw new Error("hdiutil create failed");
// Don't leave a link to /Applications in the repo: test runners would walk into it.
rmSync(join(out, "dmg", "Applications"));
const built = join(out, `${APP}.app`);
renameSync(app, built);
rmSync(join(out, "dmg"), { recursive: true, force: true });
console.log(`\nAd-hoc signed app: ${built} (${du(built)})`);
console.log(`DMG: ${dmg} (${mb(dmg)})`);
console.log(
  "\nInstall: drag the app to ~/Applications or /Applications and open it. macOS routes" +
    " agentrail:// links and allows notifications only for an app installed there, not one" +
    " under a temporary or hidden folder.",
);

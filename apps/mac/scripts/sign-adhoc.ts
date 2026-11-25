/**
 * Ad-hoc signing for a build without a Developer ID, done the way notifications need.
 *
 * The process that posts notifications is Contents/MacOS/bun, a child of the bundle's
 * `launcher`. As Electrobun leaves it (linker-signed, identifier "bun-<hash>", Info.plist not
 * sealed), macOS refused notification authorization (UNErrorDomain 1) every time. With bun signed
 * under the bundle's identifier inside a sealed ad-hoc bundle, authorization succeeded
 * (ADR-0010). Electrobun rewrites Resources/version.json after its postBuild hook, so this runs
 * on the finished inner app instead.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export function signAdhoc(bundle: string, identifier: string) {
  const sign = (args: string[]) => {
    const r = spawnSync("codesign", ["--force", "--sign", "-", ...args], { stdio: "inherit" });
    if (r.status !== 0) throw new Error(`codesign ${args.join(" ")} exited ${r.status}`);
  };
  sign(["--deep", bundle]);
  const bun = join(bundle, "Contents", "MacOS", "bun");
  if (existsSync(bun)) sign(["--identifier", identifier, bun]);
  sign([bundle]);
  const check = spawnSync("codesign", ["--verify", "--deep", "--strict", bundle], {
    stdio: "inherit",
  });
  if (check.status !== 0) throw new Error(`codesign --verify failed for ${bundle}`);
}

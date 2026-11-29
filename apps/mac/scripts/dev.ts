/**
 * `bun run --cwd apps/mac dev [-- --demo]`: builds a dev copy of the app and runs it. The dev
 * app runs the checkout's `factory up` (packages/cli/src/bin.ts) and serves apps/web/dist.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { electrobun, hutchEnv, repoDir, run } from "./hutch.ts";

if (!existsSync(join(repoDir, "apps", "web", "dist", "index.html"))) {
  console.log("dev: apps/web/dist is missing; building the web app first");
  run("bun", ["run", "web:build"]);
}
const args = process.argv.slice(2);
process.exit(
  electrobun(
    ["dev"],
    hutchEnv({
      ...(args.length ? { AGENTRAIL_MAC_ARGS: JSON.stringify(args) } : {}),
      AGENTRAIL_MAC_CWD: process.cwd(),
    }),
  ),
);

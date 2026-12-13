import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { version } from "./layout.ts";
import { npmName, optionalDependencies, platformPackages } from "./npm-stage.ts";

function readManifest(directory: string, name: string) {
  const file = join(directory, "package.json");
  const manifest: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (
    !manifest ||
    typeof manifest !== "object" ||
    !("name" in manifest) ||
    manifest.name !== name ||
    !("version" in manifest) ||
    manifest.version !== version
  )
    throw new Error(`Expected ${name}@${version} in ${file}`);
  if ("scripts" in manifest) throw new Error(`Unexpected scripts in ${file}`);
  if (name === npmName) {
    if (!("bin" in manifest) || !isDeepStrictEqual(manifest.bin, { factory: "./bin/factory.mjs" }))
      throw new Error(`Expected only the factory command in ${file}`);
  } else if ("bin" in manifest) {
    throw new Error(`Unexpected command in ${file}`);
  }
  return manifest;
}

function main() {
  const { values } = parseArgs({
    options: {
      from: { type: "string" },
      "dry-run": { type: "boolean" },
      tag: { type: "string" },
      provenance: { type: "boolean" },
      registry: { type: "string" },
    },
  });
  if (!values.from)
    throw new Error(
      "Usage: npm-publish.ts --from <npmOutDir> [--dry-run] [--tag <distTag>] [--provenance] [--registry <url>]",
    );
  const from = resolve(values.from);
  const names = [...platformPackages.map(({ manifest }) => manifest.name), npmName];
  for (const name of names) {
    const manifest = readManifest(join(from, name), name);
    if (
      name === npmName &&
      (!("optionalDependencies" in manifest) ||
        !isDeepStrictEqual(manifest.optionalDependencies, optionalDependencies))
    )
      throw new Error(
        `Expected all eight optional dependencies at ${version} in ${npmName}/package.json`,
      );
  }

  const flags = ["--tag", values.tag ?? "latest"];
  if (values.provenance) flags.push("--provenance");
  if (values.registry !== undefined) flags.push("--registry", values.registry);

  for (const name of names) {
    if (values["dry-run"]) {
      console.log(`[dry-run] npm publish ${name}@${version} ${flags.join(" ")}`);
    } else {
      // Wait for the registry to accept each platform package before publishing the meta-package.
      execFileSync("npm", ["publish", join(from, name), ...flags], { stdio: "inherit" });
    }
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`npm-publish: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

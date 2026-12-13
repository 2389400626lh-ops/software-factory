import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import template from "../../packages/npm-dist/agentrail-factory/package.json" with { type: "json" };
import { archiveEntries, layout, ROOT, selectTargets, TARGETS, version } from "./layout.ts";
import { extractArchive } from "./smoke.ts";

export const npmName = template.name;
const templateDir = join(ROOT, "packages/npm-dist", npmName);

export const platformPackages = TARGETS.map((target) => {
  const paths = layout(target);
  const os = paths.os === "windows" ? "win32" : paths.os;
  const suffix = paths.libc === "glibc" ? "-gnu" : paths.libc === "musl" ? "-musl" : "";
  const name = `${npmName}-${os}-${paths.arch}${suffix}`;
  return {
    paths,
    manifest: {
      name,
      version,
      description: `Software Factory CLI binaries for ${os} ${paths.arch}${paths.libc ? ` (${paths.libc})` : ""}`,
      license: template.license,
      repository: template.repository,
      os: [os],
      cpu: [paths.arch],
      ...(paths.libc ? { libc: [paths.libc] } : {}),
      files: ["bin/", "share/", "NOTICE", "THIRD_PARTY.md", "CHANGELOG.md"],
    },
  };
});

export const optionalDependencies = Object.fromEntries(
  platformPackages.map(({ manifest }) => [manifest.name, version]),
);

function writeManifest(directory: string, manifest: object) {
  writeFileSync(join(directory, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

function main() {
  const { values } = parseArgs({
    options: { from: { type: "string" }, out: { type: "string" }, targets: { type: "string" } },
  });
  if (!values.from || !values.out)
    throw new Error("Usage: npm-stage.ts --from <releaseDir> --out <npmOutDir> [--targets <list>]");
  const from = resolve(values.from);
  const out = resolve(values.out);
  const targets = selectTargets(values.targets === undefined, values.targets);
  const packages = platformPackages.filter(({ paths }) => targets.includes(paths.target));

  mkdirSync(out, { recursive: true });
  const work = mkdtempSync(join(out, ".stage-"));
  try {
    for (const { paths, manifest } of packages) {
      const extracted = join(work, paths.target);
      mkdirSync(extracted);
      const archive = join(from, paths.archive);
      extractArchive(archive, extracted);
      const prefix = join(extracted, paths.directory);
      if (!lstatSync(prefix).isDirectory()) throw new Error(`Invalid release layout in ${archive}`);
      // Release trees contain only regular files and directories.
      archiveEntries(extracted, paths.directory);
      for (const dir of [paths.web, paths.gateway]) {
        if (!lstatSync(join(prefix, dir)).isDirectory())
          throw new Error(`Expected a directory for ${dir} in ${archive}`);
      }
      for (const file of [
        paths.factory,
        paths.factoryNet,
        "LICENSE",
        "NOTICE",
        "THIRD_PARTY.md",
        "share/factory/DEPENDENCY_NOTICES.txt",
        `${paths.web}/THIRD_PARTY_WEB.md`,
        "README.md",
      ]) {
        if (!lstatSync(join(prefix, file)).isFile())
          throw new Error(`Expected a file for ${file} in ${archive}`);
      }
      // The release format marks both executables 0755. Restore that even under a restrictive umask.
      for (const executable of [paths.factory, paths.factoryNet])
        chmodSync(join(prefix, executable), 0o755);
      writeManifest(prefix, manifest);
      renameSync(prefix, join(work, manifest.name));
    }

    const meta = join(work, npmName);
    mkdirSync(join(meta, "bin"), { recursive: true });
    cpSync(join(templateDir, "bin/factory.mjs"), join(meta, "bin/factory.mjs"));
    chmodSync(join(meta, "bin/factory.mjs"), 0o755);
    cpSync(join(templateDir, "README.md"), join(meta, "README.md"));
    cpSync(join(ROOT, "LICENSE"), join(meta, "LICENSE"));
    writeManifest(meta, { ...template, version, optionalDependencies });

    for (const name of [...packages.map(({ manifest }) => manifest.name), npmName]) {
      const destination = join(out, name);
      rmSync(destination, { recursive: true, force: true });
      renameSync(join(work, name), destination);
    }
    console.log(
      `npm-stage: staged ${packages.length} platform package(s) and ${npmName}@${version}`,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`npm-stage: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

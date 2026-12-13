#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const installer = "https://get.agentrail.co";

/** Return the npm package for a supported OS, CPU, and Linux libc. */
export function resolvePlatformPackage(platform, arch, isMusl) {
  if (!["darwin", "linux", "win32"].includes(platform) || !["arm64", "x64"].includes(arch)) {
    throw new Error(
      `Unsupported platform ${platform}-${arch}. See ${installer} for installation options.`,
    );
  }
  const libc = platform === "linux" ? (isMusl ? "-musl" : "-gnu") : "";
  return `agentrail-factory-${platform}-${arch}${libc}`;
}

function detectMusl() {
  if (process.platform !== "linux") return false;
  const report = process.report?.getReport?.();
  if (typeof report?.header?.glibcVersionRuntime === "string") return false;

  // Bun can lack the runtime glibc report. Inspect the system dynamic loaders.
  const loaders = ["/lib", "/lib64"].flatMap((dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  });
  if (loaders.some((name) => name.startsWith("ld-linux"))) return false;
  return loaders.some((name) => name.startsWith("ld-musl-")) || existsSync("/etc/alpine-release");
}

function fail(message) {
  console.error(`agentrail-factory: ${message}`);
  process.exitCode = 1;
}

function run() {
  let name;
  try {
    name = resolvePlatformPackage(process.platform, process.arch, detectMusl());
  } catch (error) {
    fail(error.message);
    return;
  }

  const require = createRequire(import.meta.url);
  let manifest;
  try {
    manifest = require.resolve(`${name}/package.json`);
  } catch {
    fail(
      `Missing ${name}. Reinstall with npm install -g agentrail-factory --include=optional or visit ${installer}.`,
    );
    return;
  }

  const executable = join(
    dirname(manifest),
    "bin",
    process.platform === "win32" ? "factory.exe" : "factory",
  );
  const child = spawn(executable, process.argv.slice(2), { stdio: "inherit" });
  const interrupt = () => child.kill("SIGINT");
  const terminate = () => child.kill("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  child.once("error", (error) => {
    fail(
      `Could not run ${name}: ${error.message}. Reinstall agentrail-factory or visit ${installer}.`,
    );
  });
  child.once("close", (code, signal) => {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    process.exitCode ??= code ?? (signal ? 128 + constants.signals[signal] : 1);
  });
}

// npm symlinks the factory command to this file on POSIX.
const entry = process.argv[1];
if (
  entry &&
  existsSync(entry) &&
  realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
) {
  run();
}

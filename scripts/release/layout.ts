import { existsSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import cliPackage from "../../packages/cli/package.json" with { type: "json" };

export const version = cliPackage.version;

export const ROOT = resolve(import.meta.dirname, "../..");
export const DEFAULT_OUT = join(ROOT, "dist/release");
export const TARGETS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
  "linux-x64-musl",
  "linux-arm64-musl",
  "windows-x64",
  "windows-arm64",
] as const;
export type Target = (typeof TARGETS)[number];

export type TargetOs = "darwin" | "linux" | "windows";
export type TargetArch = "x64" | "arm64";
export type TargetLibc = "glibc" | "musl";
export type ArchiveFormat = "tar.gz" | "zip";

export function isTarget(target: string): target is Target {
  return TARGETS.some((supported) => supported === target);
}

export interface HostInfo {
  platform: string;
  arch: string;
  /** Whether a Linux host uses musl libc (Alpine). Ignored elsewhere. */
  musl: boolean;
}

/**
 * Whether this Linux host runs on musl. Node reports the glibc version it runs against; Bun
 * does not, so fall back to the dynamic loader: musl ships `ld-musl-*`, glibc `ld-linux-*`.
 */
export function detectMusl(): boolean {
  if (process.platform !== "linux") return false;
  const report = process.report?.getReport?.() as
    | { header?: { glibcVersionRuntime?: unknown } }
    | undefined;
  if (typeof report?.header?.glibcVersionRuntime === "string") return false;
  const loaders = (dir: string) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  const lib = [...loaders("/lib"), ...loaders("/lib64")];
  if (lib.some((name) => name.startsWith("ld-linux"))) return false;
  return lib.some((name) => name.startsWith("ld-musl-")) || existsSync("/etc/alpine-release");
}

export function hostTarget(
  host: HostInfo = {
    platform: process.platform,
    arch: process.arch,
    musl: detectMusl(),
  },
): Target {
  const os = host.platform === "win32" ? "windows" : host.platform;
  const libc = os === "linux" && host.musl ? "-musl" : "";
  const target = `${os}-${host.arch}${libc}`;
  if (!isTarget(target)) throw new Error(`unsupported release host: ${host.platform}-${host.arch}`);
  return target;
}

export function selectTargets(
  all: boolean,
  list: string | undefined,
  host: () => Target = hostTarget,
): readonly Target[] {
  if (all && list !== undefined) throw new Error("choose either --all or --targets");
  if (all) return TARGETS;
  if (list === undefined) return [host()];
  return [
    ...new Set(
      list.split(",").map((target) => {
        if (!isTarget(target)) throw new Error(`unsupported release target: "${target}"`);
        return target;
      }),
    ),
  ];
}

export interface TargetLayout {
  target: Target;
  os: TargetOs;
  arch: TargetArch;
  /** Linux C library; undefined for Darwin and Windows. */
  libc: TargetLibc | undefined;
  /** `bun build --compile --target` value. */
  bunTarget: `bun-${Target}`;
  goos: TargetOs;
  goarch: "amd64" | "arm64";
  /** Executable suffix: `.exe` on Windows, empty elsewhere. */
  exe: "" | ".exe";
  archiveFormat: ArchiveFormat;
  /** Top-level directory inside the archive. */
  directory: string;
  archive: string;
  factory: string;
  factoryNet: string;
  web: string;
  gateway: string;
}

export function layout(target: Target): TargetLayout {
  const [os, arch, variant] = target.split("-") as [TargetOs, TargetArch, "musl" | undefined];
  const windows = os === "windows";
  const exe = windows ? ".exe" : "";
  const archiveFormat: ArchiveFormat = windows ? "zip" : "tar.gz";
  const directory = `factory-${version}-${target}`;
  return {
    target,
    os,
    arch,
    libc: os === "linux" ? (variant ?? "glibc") : undefined,
    bunTarget: `bun-${target}`,
    goos: os,
    goarch: arch === "x64" ? "amd64" : "arm64",
    exe,
    archiveFormat,
    directory,
    archive: `${directory}.${archiveFormat}`,
    factory: `bin/factory${exe}`,
    factoryNet: `bin/factory-net${exe}`,
    web: "share/factory/web",
    gateway: "share/factory/gateway",
  };
}

/** Byte-order comparison, the order archive entries and checksum lines use. */
export function byteOrder(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/**
 * Relative paths, including the top-level directory, in byte order. Separators are always `/`,
 * as tar manifests and ZIP entry names require, even on Windows.
 */
export function archiveEntries(cwd: string, directory: string): string[] {
  const entries: string[] = [directory];
  for (const entry of readdirSync(join(cwd, directory), { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isDirectory() && !entry.isFile())
      throw new Error(`unexpected archive entry: ${path}`);
    entries.push(relative(cwd, path).replaceAll("\\", "/"));
  }
  return entries.sort(byteOrder);
}

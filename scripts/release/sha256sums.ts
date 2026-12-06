import { layout, type Target } from "./layout.ts";

/** Where tagged release assets live: `<base>/v<version>/<archive>`. */
export const RELEASE_BASE_URL =
  "https://github.com/agentrail-co/software-factory/releases/download";

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** A release version without the leading `v`, as `packages/cli/package.json` holds it. */
export function assertVersion(version: string): string {
  if (!VERSION_PATTERN.test(version)) throw new Error(`invalid release version: "${version}"`);
  return version;
}

/** Parses `sha256sum` output (`<hex>  <file>` or `<hex> *<file>`) into file → lowercase hex. */
export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.trim() === "") continue;
    const match = /^([0-9A-Fa-f]{64}) [ *]([^\s/\\]+)$/.exec(line);
    if (!match) throw new Error(`malformed SHA256SUMS line: "${line}"`);
    const [, hash, file] = match as unknown as [string, string, string];
    if (sums.has(file)) throw new Error(`SHA256SUMS lists ${file} twice`);
    sums.set(file, hash.toLowerCase());
  }
  return sums;
}

export interface ReleaseAsset {
  target: Target;
  archive: string;
  directory: string;
  url: string;
  sha256: string;
}

/** The checksummed archive of one target at `version`, or an error if SHA256SUMS lacks it. */
export function releaseAsset(
  sums: ReadonlyMap<string, string>,
  version: string,
  target: Target,
  baseUrl: string = RELEASE_BASE_URL,
): ReleaseAsset {
  const directory = `factory-${assertVersion(version)}-${target}`;
  const archive = `${directory}.${layout(target).archiveFormat}`;
  const sha256 = sums.get(archive);
  if (sha256 === undefined) throw new Error(`SHA256SUMS has no entry for ${archive}`);
  return {
    target,
    archive,
    directory,
    url: `${baseUrl.replace(/\/+$/, "")}/v${version}/${archive}`,
    sha256,
  };
}

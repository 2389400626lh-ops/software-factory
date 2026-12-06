import { parseArgs } from "node:util";

export interface UpgradeArgs {
  version?: string;
  check?: boolean;
  json?: boolean;
  force?: boolean;
}

type UpgradeParsed = { ok: true; args: UpgradeArgs } | { ok: false; message: string } | "help";

export const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function parseUpgradeArgs(args: readonly string[]): UpgradeParsed {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "string" },
        check: { type: "boolean" },
        json: { type: "boolean" },
        force: { type: "boolean" },
      },
    });
    if (values.help || positionals[0] === "help") return "help";
    if (positionals.length) return { ok: false, message: "upgrade takes no arguments" };
    let version: string | undefined;
    if (values.version !== undefined) {
      version = values.version.replace(/^v/, "");
      if (!SEMVER.test(version)) {
        return { ok: false, message: "--version expects a release such as 1.2.3" };
      }
    }
    return {
      ok: true,
      args: {
        ...(version && { version }),
        ...(values.check && { check: true }),
        ...(values.json && { json: true }),
        ...(values.force && { force: true }),
      },
    };
  } catch {
    return { ok: false, message: "invalid upgrade options; see factory upgrade --help" };
  }
}

export const UPGRADE_USAGE_LINE = "factory upgrade [--version <v>] [--check] [--json] [--force]";
export const UPGRADE_USAGE = `Update a standalone factory install to the latest (or a given) release.

  ${UPGRADE_USAGE_LINE}

--check reports the installed and latest versions without changing anything. The
archive is verified against the release SHA256SUMS before any file is replaced, and a
failed swap is rolled back. Installs managed by Homebrew, npm or winget are not
modified: factory prints the matching upgrade command instead. --force skips that
advice (and the source-run check) when the files still follow the standard layout.
FACTORY_RELEASE_API_URL and FACTORY_RELEASE_BASE_URL point at a mirror (https only,
or http on loopback).
`;

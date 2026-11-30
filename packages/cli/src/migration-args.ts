import { parseArgs } from "node:util";
import type { Sha256 } from "@agentrail/contracts";
import type { OperatorFence } from "@agentrail/core";
import { fenceChecks } from "./coordinator.ts";
import { isInstallationKey, isNodeId } from "./coordinator-identity.ts";

export type ExportArgs = {
  dir: string;
  targetKey: string;
  targetNode: string;
  confirmed?: OperatorFence["confirmed"];
};
export const EXPORT_USAGE =
  "factory export <dir> --target-key <installationKey> --target-node <nodeId> [--allow-offline-recovery --confirm <checks>]";
export function parseExportArgs(argv: string[]) {
  if (argv.includes("--help") || argv.includes("-h")) return { command: "help" } as const;
  try {
    const { positionals, values: v } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        "target-key": { type: "string" },
        "target-node": { type: "string" },
        "allow-offline-recovery": { type: "boolean" },
        confirm: { type: "string" },
      },
    });
    const [dir] = positionals,
      targetKey = v["target-key"],
      targetNode = v["target-node"],
      confirmed = fenceChecks(v.confirm);
    if (
      positionals.length === 1 &&
      dir &&
      targetKey &&
      isInstallationKey(targetKey) &&
      targetNode &&
      isNodeId(targetNode) &&
      (v["allow-offline-recovery"] ? confirmed : !v.confirm)
    )
      return {
        command: "export",
        args: { dir, targetKey, targetNode, ...(confirmed && { confirmed }) },
      } as const;
  } catch {}
  return { command: "error", message: EXPORT_USAGE } as const;
}

export type ImportArgs = { dir: string; into: string; digest: Sha256; node?: string };
export const IMPORT_USAGE =
  "factory import <dir> --into <target> --digest <trusted-manifest-sha256> [--node <nodeId>]";
export function parseImportArgs(argv: string[]) {
  if (argv.includes("--help") || argv.includes("-h")) return { command: "help" } as const;
  try {
    const { positionals, values: v } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { into: { type: "string" }, digest: { type: "string" }, node: { type: "string" } },
    });
    if (
      positionals.length === 1 &&
      positionals[0] &&
      v.into &&
      v.digest &&
      /^sha256:[0-9a-f]{64}$/.test(v.digest) &&
      (!v.node || isNodeId(v.node))
    )
      return {
        command: "import",
        args: {
          dir: positionals[0],
          into: v.into,
          digest: v.digest,
          ...(v.node && { node: v.node }),
        },
      } as const;
  } catch {}
  return { command: "error", message: IMPORT_USAGE } as const;
}

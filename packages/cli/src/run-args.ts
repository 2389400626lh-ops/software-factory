import { parseArgs } from "node:util";
import { DEFAULT_PORT } from "./up-args.ts";

export const DEFAULT_RUN_URL = `http://127.0.0.1:${DEFAULT_PORT}`;

export interface RunArgs {
  title: string;
  body?: string;
  workflow?: string;
  labels: string[];
  url?: string;
  token?: string;
  dedupeKey?: string;
  follow: boolean;
  json: boolean;
}

export function parseRunArgs(
  args: string[],
): { ok: true; args: RunArgs } | { ok: false; message: string } | "help" {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        title: { type: "string" },
        body: { type: "string" },
        workflow: { type: "string" },
        label: { type: "string", multiple: true },
        url: { type: "string" },
        token: { type: "string" },
        "dedupe-key": { type: "string" },
        follow: { type: "boolean", short: "f" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) return "help";
    const title = values.title ?? positionals[0];
    if (!title?.trim() || positionals.length > (values.title === undefined ? 1 : 0)) {
      return { ok: false, message: "run needs exactly one title as an argument or --title" };
    }
    const dedupeKey = values["dedupe-key"];
    const labels = values.label ?? [];
    if (labels.some((label) => !label.trim())) {
      return { ok: false, message: "--label needs a label" };
    }
    if (dedupeKey !== undefined && !dedupeKey.trim()) {
      return { ok: false, message: "--dedupe-key needs a key" };
    }
    return {
      ok: true,
      args: {
        title,
        ...(values.body !== undefined && { body: values.body }),
        ...(values.workflow !== undefined && { workflow: values.workflow }),
        labels: [...new Set(labels)],
        ...(values.url !== undefined && { url: values.url }),
        ...(values.token !== undefined && { token: values.token }),
        ...(dedupeKey !== undefined && { dedupeKey }),
        follow: !!values.follow,
        json: !!values.json,
      },
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export const RUN_USAGE_LINE =
  "factory run <title> [--body <text>] [--workflow <name>] [--label <label>] [--url <url>] [--token <bearer>] [--dedupe-key <key>] [-f] [--json]";

export const RUN_USAGE = `${RUN_USAGE_LINE}

Submit a work item to a running coordinator.

  --title <text>      Set the title instead of passing it as an argument.
  --body <text>       Describe the work item.
  --workflow <name>   Select a workflow. Defaults to the coordinator's workflow.
  --label <label>     Add a label. Repeat for multiple labels.
  --url <url>         Coordinator URL (FACTORY_URL or ${DEFAULT_RUN_URL}).
  --token <bearer>    Bearer token (FACTORY_TOKEN).
  --dedupe-key <key>  Reuse a submission with this key.
  -f, --follow        Print progress until the run ends or waits for approval.
  --json              Print JSON, or JSON Lines with --follow.
  -h, --help          Show this help.
`;

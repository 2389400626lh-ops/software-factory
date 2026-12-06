/**
 * Editor support that needs no network: the v1beta1 JSON Schemas written into the repository
 * (`.factory/.schemas/`), and the mapping that tells an editor which schema a file uses.
 *
 * - **The schemas** come from `@agentrail/contracts` (compiled into the binary), limited to the
 *   ones a `.factory/` file can be checked against and what those refer to. The copies have no
 *   `$id`: the published domain isn't decided, and with an `$id` an editor would resolve
 *   `common.schema.json` against that URL and go to the network. Without one, every `$ref`
 *   resolves to the file beside it.
 * - **A modeline** at the top of each YAML file (`# yaml-language-server: $schema=<path>`) is
 *   read by the YAML language server (VS Code's YAML extension, Neovim, Helix, Zed) with no
 *   settings at all.
 * - **`.vscode/settings.json`** maps the directories to the schemas (`yaml.schemas`), so a new
 *   file gets completion before it has a modeline.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { API_VERSION, type JsonSchema, loadSchemas } from "@agentrail/contracts";
import type { DocumentKind } from "./seams.ts";

/** The directory the schemas are written to, inside `.factory/`. */
export const SCHEMA_DIR = ".schemas";

/** Which schema a file under `.factory/` uses, by where it sits. */
export const SCHEMA_MAP: ReadonlyArray<{
  kind: DocumentKind;
  /** Schema file name without `.schema.json`. */
  schema: string;
  /** `factory.yaml`, or the directory the kind lives in. */
  location: string;
}> = [
  { kind: "Factory", schema: "factory", location: "factory.yaml" },
  { kind: "WorkflowTemplate", schema: "workflow-template", location: "workflows" },
  { kind: "Gate", schema: "gate", location: "gates" },
  { kind: "ApprovalPolicy", schema: "approval-policy", location: "approvals" },
  { kind: "TaskProfile", schema: "task-profile", location: "profiles" },
  { kind: "Runner", schema: "runner", location: "runners" },
  { kind: "Pool", schema: "pool", location: "pools" },
  { kind: "ModelRouter", schema: "router", location: "routers" },
  { kind: "BenchmarkSuite", schema: "benchmark-suite", location: "benchmarks" },
];

export interface GeneratedFile {
  /** File name inside `.factory/.schemas/`. */
  name: string;
  content: string;
}

function refsOf(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const n of node) refsOf(n, out);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "$ref" && typeof value === "string") {
      const file = value.split("#")[0] as string;
      if (file.endsWith(".schema.json")) out.add(file.slice(0, -".schema.json".length));
    } else refsOf(value, out);
  }
}

const README = `# .factory/.schemas

The \`${API_VERSION}\` JSON Schemas for the files in \`.factory/\`, so an editor completes and
checks them with no network. Written by \`factory schemas\` (and \`factory init\`); don't edit
them. After upgrading the factory CLI, run \`factory schemas\` again; \`factory schemas --check\`
exits 1 when these copies are out of date.

Each YAML file names its schema in its first line:

    # yaml-language-server: $schema=../.schemas/gate.schema.json

\`factory validate\` does not read these files. It uses the schemas built into the CLI, and it
also checks what a schema can't: references between files, \`extends:\` and CEL expressions.
`;

/**
 * The files of `.factory/.schemas/`: every schema a configuration document can be checked
 * against, every schema those refer to, and a README. Deterministic, so `--check` can compare.
 */
export function schemaFiles(): GeneratedFile[] {
  const all = new Map(loadSchemas().map((s) => [s.name, s.schema] as const));
  const wanted = new Set<string>();
  const queue = SCHEMA_MAP.map((m) => m.schema);
  while (queue.length > 0) {
    const name = queue.pop() as string;
    if (wanted.has(name)) continue;
    const schema = all.get(name);
    if (schema === undefined) throw new Error(`no schema named ${name}`);
    wanted.add(name);
    const refs = new Set<string>();
    refsOf(schema, refs);
    queue.push(...refs);
  }
  const files = [...wanted].sort().map((name) => {
    const { $id: _id, ...rest } = all.get(name) as JsonSchema;
    return { name: `${name}.schema.json`, content: `${JSON.stringify(rest, null, 2)}\n` };
  });
  return [...files, { name: "README.md", content: README }];
}

const MODELINE = /^#\s*yaml-language-server:\s*\$schema=\S*[^\S\n]*$/m;

/** The schema for a file, from its path inside `.factory/` (`/`-separated); undefined if none. */
export function schemaFor(relPath: string): string | undefined {
  const parts = relPath.split("/");
  if (parts.length === 1) return parts[0] === "factory.yaml" ? "factory" : undefined;
  return SCHEMA_MAP.find((m) => m.location === parts[0])?.schema;
}

/** The modeline for a file at `relPath` inside `.factory/`. */
export function modelineFor(relPath: string): string | undefined {
  const schema = schemaFor(relPath);
  if (schema === undefined) return undefined;
  const target = posix.join(SCHEMA_DIR, `${schema}.schema.json`);
  const from = posix.dirname(relPath);
  return `# yaml-language-server: $schema=${posix.relative(from, target)}`;
}

/**
 * `text` with the modeline for `relPath` as its first line. An existing modeline in the leading
 * comment block is replaced; everything else is left as it is.
 */
export function withModeline(text: string, relPath: string): string {
  const line = modelineFor(relPath);
  if (line === undefined) return text;
  // Only a modeline before the first YAML content counts; the server reads the leading comments.
  const firstContent = text.search(/^(?![ \t]*(?:#|$))/m);
  const head = firstContent === -1 ? text : text.slice(0, firstContent);
  if (MODELINE.test(head))
    return head.replace(MODELINE, line) + (firstContent === -1 ? "" : text.slice(firstContent));
  return `${line}\n${text}`;
}

const toPosix = (p: string) => (sep === "/" ? p : p.split(sep).join("/"));

/** The `yaml.schemas` entries for a `.factory` directory, relative to the project directory. */
export function vscodeSchemas(projectDir: string, factoryDir: string): Record<string, string[]> {
  const rel = toPosix(relative(projectDir, factoryDir)) || ".";
  const out: Record<string, string[]> = {};
  for (const m of SCHEMA_MAP) {
    const schema = `./${posix.join(rel, SCHEMA_DIR, `${m.schema}.schema.json`)}`;
    out[schema] =
      m.location === "factory.yaml"
        ? [posix.join(rel, "factory.yaml")]
        : [posix.join(rel, m.location, "**/*.yaml"), posix.join(rel, m.location, "**/*.yml")];
  }
  return out;
}

export type EditorOutcome =
  /** The file was written, or already had the mapping. */
  | { action: "created" | "updated" | "unchanged"; path: string }
  /** The file exists and was left alone; `snippet` is what to add to it by hand. */
  | { action: "skipped"; path: string; why: string; snippet: string };

/**
 * Adds the schema mapping to `.vscode/settings.json` in `projectDir`.
 *
 * An existing file is only touched when `merge` is set and it is plain JSON: VS Code allows
 * comments in settings, and rewriting such a file would lose them. Other settings and other
 * `yaml.schemas` entries are kept. Nothing is written when `write` is false.
 */
export function vscodeSettings(
  projectDir: string,
  factoryDir: string,
  options: { merge: boolean; write: boolean },
): EditorOutcome {
  const path = join(projectDir, ".vscode", "settings.json");
  const display = ".vscode/settings.json";
  const mapping = vscodeSchemas(projectDir, factoryDir);
  const snippet = `${JSON.stringify({ "yaml.schemas": mapping }, null, 2)}\n`;
  if (!existsSync(path)) {
    if (options.write) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, snippet);
    }
    return { action: "created", path: display };
  }
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {
      action: "skipped",
      path: display,
      why: "it has comments or isn't plain JSON, so it wasn't rewritten",
      snippet,
    };
  }
  if (typeof settings !== "object" || settings === null || Array.isArray(settings))
    return { action: "skipped", path: display, why: "it isn't a JSON object", snippet };
  const current = (settings as Record<string, unknown>)["yaml.schemas"];
  const existing =
    typeof current === "object" && current !== null && !Array.isArray(current)
      ? (current as Record<string, unknown>)
      : {};
  const same = Object.entries(mapping).every(
    ([schema, globs]) => JSON.stringify(existing[schema]) === JSON.stringify(globs),
  );
  if (same) return { action: "unchanged", path: display };
  if (!options.merge)
    return {
      action: "skipped",
      path: display,
      why: "it already exists (`factory schemas` adds the mapping to it)",
      snippet,
    };
  if (options.write) {
    const merged = { ...settings, "yaml.schemas": { ...existing, ...mapping } };
    writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`);
  }
  return { action: "updated", path: display };
}

/**
 * Agents written in Markdown: `.factory/agents/<name>.md`, YAML front matter
 * (agent.schema.json) between `---` lines, then the instructions.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Agent, type ValidationIssue, validate } from "@agentrail/contracts";
import type { AgentDefinition, Result } from "@agentrail/workflow";
import { isNode, LineCounter, parseDocument } from "yaml";
import { sha256Ref } from "./hash.ts";

export type AgentErrorCode =
  /** The name can't be a file name: it doesn't match the schema's `Name`. */
  | "agent_name_invalid"
  | "agent_not_found"
  | "agent_unreadable"
  /** No front matter, or YAML that does not parse to a mapping. */
  | "agent_front_matter"
  /** The front matter fails agent.schema.json, or the instructions are empty. */
  | "agent_invalid"
  /** `name` differs from the file name. */
  | "agent_name_mismatch";

export type AgentProblem = {
  /** The front matter field, as a dotted path (`tools.allow[0]`). Absent for whole-file problems. */
  field?: string;
  /** 1-based line in the file, when known. */
  line?: number;
  message: string;
};

export type AgentError = {
  code: AgentErrorCode;
  /** One line per problem, each starting with the file. */
  message: string;
  file: string;
  problems: AgentProblem[];
};

/** Front matter the loader reads at most; agents are small. */
const MAX_AGENT_BYTES = 256 * 1024;
const NAME = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/;

/** The path of an agent's file inside a `.factory/` directory. */
export function agentPath(factoryDir: string, name: string): string {
  return join(factoryDir, "agents", `${name}.md`);
}

/** Reads `.factory/agents/<name>.md` under `factoryDir` (the `.factory` directory itself). */
export async function loadAgent(
  factoryDir: string,
  name: string,
): Promise<Result<AgentDefinition, AgentError>> {
  const display = join("agents", `${name}.md`);
  if (!NAME.test(name)) {
    return failure("agent_name_invalid", display, [
      {
        message: `${JSON.stringify(name)} is not an agent name (lowercase letters, digits, '.', '-', '_')`,
      },
    ]);
  }
  const file = agentPath(factoryDir, name);
  let bytes: Uint8Array;
  try {
    bytes = await readFile(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return failure("agent_not_found", file, [{ message: `no agent named ${name}` }]);
    }
    return failure("agent_unreadable", file, [
      { message: `can't read the file (${code ?? "unknown error"})` },
    ]);
  }
  return parseAgent(bytes, { file, name });
}

/**
 * Parses an agent file's bytes. `name` is the file name without `.md`, which
 * the front matter's `name` must equal. `file` is only used in messages.
 */
export function parseAgent(
  bytes: Uint8Array,
  options: { file: string; name: string },
): Result<AgentDefinition, AgentError> {
  const { file, name } = options;
  if (bytes.byteLength > MAX_AGENT_BYTES) {
    return failure("agent_unreadable", file, [
      { message: `the file is larger than ${MAX_AGENT_BYTES / 1024} KiB` },
    ]);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return failure("agent_unreadable", file, [{ message: "the file is not UTF-8" }]);
  }
  const split = splitFrontMatter(text.startsWith("﻿") ? text.slice(1) : text);
  if (!split) {
    return failure("agent_front_matter", file, [
      {
        line: 1,
        message: "expected front matter: a '---' line, YAML, and a closing '---' line",
      },
    ]);
  }

  const lineCounter = new LineCounter();
  const doc = parseDocument(split.yaml, { lineCounter, prettyErrors: false, uniqueKeys: true });
  // Line numbers in the file: the YAML starts after the opening '---' line.
  const lineOf = (offset: number | undefined) =>
    offset === undefined ? undefined : lineCounter.linePos(offset).line + 1;
  if (doc.errors.length > 0) {
    return failure(
      "agent_front_matter",
      file,
      doc.errors.map((e) => ({
        ...withLine(lineOf(e.pos[0])),
        message: `YAML: ${firstLine(e.message)}`,
      })),
    );
  }
  const meta: unknown = doc.toJS({ maxAliasCount: 100 });
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
    return failure("agent_front_matter", file, [
      { line: 2, message: "the front matter must be a YAML mapping" },
    ]);
  }

  const checked = validate("Agent", meta);
  if (!checked.ok) {
    return failure(
      "agent_invalid",
      file,
      checked.errors.map((issue) => {
        const path = issuePath(issue);
        const node = doc.getIn(path, true);
        const line = isNode(node) ? lineOf(node.range?.[0]) : undefined;
        const field = fieldName(path);
        return {
          ...(field !== undefined ? { field } : {}),
          ...withLine(line),
          message: issueMessage(issue),
        };
      }),
    );
  }
  const agent: Agent = checked.value;
  if (agent.name !== name) {
    const node = doc.getIn(["name"], true);
    return failure("agent_name_mismatch", file, [
      {
        field: "name",
        ...withLine(isNode(node) ? lineOf(node.range?.[0]) : undefined),
        message: `is ${JSON.stringify(agent.name)} but the file is ${name}.md; they must match`,
      },
    ]);
  }
  const instructions = split.body.replace(/^\r?\n/, "");
  if (instructions.trim() === "") {
    return failure("agent_invalid", file, [
      {
        field: "instructions",
        line: split.bodyLine,
        message: "the agent has no instructions after the front matter",
      },
    ]);
  }
  return { ok: true, value: { meta: agent, instructions, digest: sha256Ref(bytes) } };
}

function splitFrontMatter(
  text: string,
): { yaml: string; body: string; bodyLine: number } | undefined {
  const open = /^---[ \t]*\r?\n/.exec(text);
  if (!open) return undefined;
  const rest = text.slice(open[0].length);
  const close = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!close) return undefined;
  const yaml = rest.slice(0, close.index);
  const bodyLine = 2 + (yaml.match(/\n/g)?.length ?? 0) + 1;
  return { yaml, body: rest.slice(close.index + close[0].length), bodyLine };
}

function issuePath(issue: ValidationIssue): (string | number)[] {
  const path = issue.pointer
    .split("/")
    .slice(1)
    .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"))
    .map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  const extra =
    issue.keyword === "additionalProperties"
      ? issue.params.additionalProperty
      : issue.keyword === "required"
        ? issue.params.missingProperty
        : undefined;
  if (typeof extra === "string") path.push(extra);
  return path;
}

function fieldName(path: readonly (string | number)[]): string | undefined {
  if (path.length === 0) return undefined;
  return path
    .map((part, i) => (typeof part === "number" ? `[${part}]` : i === 0 ? part : `.${part}`))
    .join("");
}

function issueMessage(issue: ValidationIssue): string {
  switch (issue.keyword) {
    case "required":
      return "is required";
    case "additionalProperties":
      return "is not a known field";
    case "enum":
      return `must be one of ${(issue.params.allowedValues as unknown[]).map((v) => JSON.stringify(v)).join(", ")}`;
    default:
      return issue.message;
  }
}

function withLine(line: number | undefined): { line?: number } {
  return line === undefined ? {} : { line };
}

function firstLine(message: string): string {
  return message.split("\n")[0] ?? message;
}

function failure(
  code: AgentErrorCode,
  file: string,
  problems: AgentProblem[],
): { ok: false; error: AgentError } {
  const message = problems
    .map((p) => {
      const where = p.line === undefined ? file : `${file}:${p.line}`;
      return p.field ? `${where}: ${p.field} ${p.message}` : `${where}: ${p.message}`;
    })
    .join("\n");
  return { ok: false, error: { code, message, file, problems } };
}

/**
 * Agents: `.factory/agents/<name>.md`, YAML front matter (agent.schema.json) and instructions.
 *
 * Each file is parsed with the loader the workflow engine uses (`parseAgent` from
 * @agentrail/agent-stage), so `validate` and a run agree on what a valid agent is: the front
 * matter parses and fits the schema, its `name` is the file name, and there are instructions.
 * Then every agent stage names an agent that exists: `agent:`, or the stage id by default.
 *
 * Agent checks apply to a factory that runs agent work: one with an `agents/` directory, or a
 * workflow that extends a built-in template (whose stages are agents). A directory of examples
 * with neither, such as examples/, is not checked for agent files.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseAgent } from "@agentrail/agent-stage";
import type { Problem } from "../problems.ts";
import type { Reporter } from "../report.ts";
import { hasTemplate, isRec, str } from "../util.ts";
import { type DocEntry, entriesOf, type Workspace } from "../workspace.ts";
import { type Effective, extendsBuiltin } from "./extends.ts";

const AGENT_FILE = /^agents\/([^/]+)\.md$/;

/** Whether the factory runs agent work, so its agents are checked (see the file comment). */
export function agentsApply(ws: Workspace): boolean {
  if (ws.single) return false;
  const dir = join(ws.root, "agents");
  if (existsSync(dir) && statSync(dir).isDirectory()) return true;
  return entriesOf(ws, "WorkflowTemplate").some((e) => extendsBuiltin(ws, e));
}

/** The agent files in the workspace: name (the file name without `.md`) to display path. */
export function agentFiles(ws: Workspace): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of [...ws.otherFiles].sort()) {
    const m = AGENT_FILE.exec(rel);
    if (m) out.set(m[1] as string, `${ws.rootDisplay}/${rel}`);
  }
  return out;
}

/** Parses every agent file and reports what is wrong with it, with the line. */
export function checkAgentFiles(ws: Workspace, problems: Problem[]): void {
  for (const [name, file] of agentFiles(ws)) {
    const parsed = parseAgent(readFileSync(join(ws.root, "agents", `${name}.md`)), {
      file,
      name,
    });
    if (parsed.ok) continue;
    const code = `agent-${parsed.error.code.replace(/^agent_/, "").replaceAll("_", "-")}`;
    for (const p of parsed.error.problems) {
      problems.push({
        severity: "error",
        code,
        message: p.field ? `${p.field} ${p.message}` : p.message,
        file,
        line: p.line ?? null,
        column: p.line === undefined ? null : 1,
        ...(p.field
          ? { pointer: `/${p.field.replace(/\[(\d+)\]/g, ".$1").replaceAll(".", "/")}` }
          : {}),
      });
    }
  }
}

/**
 * Every agent stage of a workflow, after `extends:`, names an agent file that exists. A stage the
 * workflow inherits is reported at its `extends:`; one it declares, at its `agent:` or `id`.
 */
export function checkAgentReferences(
  ws: Workspace,
  entry: DocEntry,
  effective: Effective | undefined,
  r: Reporter,
): void {
  if (!effective?.complete || !Array.isArray(effective.spec.stages)) return;
  const files = agentFiles(ws);
  const own =
    isRec(entry.data) && isRec(entry.data.spec) && Array.isArray(entry.data.spec.stages)
      ? entry.data.spec.stages
      : [];
  for (const stage of effective.spec.stages) {
    if (!isRec(stage) || stage.kind !== "agent") continue;
    const id = str(stage.id);
    const name = str(stage.agent) ?? id;
    if (id === undefined || name === undefined || hasTemplate(name) || files.has(name)) continue;
    const i = own.findIndex((s) => isRec(s) && s.id === id);
    const declared = i === -1 ? undefined : (own[i] as Record<string, unknown>);
    const path =
      declared === undefined
        ? ["extends"]
        : ["spec", "stages", i, declared.agent === undefined ? "id" : "agent"];
    const known = [...files.keys()].sort();
    r.add(
      entry,
      "error",
      "unknown-agent",
      `agent stage ${JSON.stringify(id)}${declared === undefined ? " (from the base template)" : ""} needs the agent ${JSON.stringify(name)}: ${ws.rootDisplay}/agents/${name}.md doesn't exist`,
      path,
      "value",
      {
        hint:
          known.length > 0
            ? `Create ${ws.rootDisplay}/agents/${name}.md, or set the stage's \`agent:\` to one that exists: ${known.map((k) => JSON.stringify(k)).join(", ")}.`
            : `Create ${ws.rootDisplay}/agents/${name}.md. \`factory init\` writes the default triage, plan and implement agents when they are missing, and never changes a file that exists.`,
      },
    );
  }
}

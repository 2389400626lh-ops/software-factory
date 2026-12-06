/**
 * Agents: `.factory/agents/<name>.md`, YAML front matter (agent.schema.json) and instructions.
 *
 * Each file is parsed with the loader the workflow engine uses (`parseAgent` from
 * @agentrail/agent-stage), so `validate` and a run agree on what a valid agent is: the front
 * matter parses and fits the schema, its `name` is the file name, and there are instructions.
 * Then every agent stage names an agent that exists: `agent:`, or the stage id by default. The
 * rule is the shared loader's (agent-loader.ts), so `validate`, `simulate` and `factory up` agree:
 * a local file wins, and an absent default agent (triage, plan, implement) is the copy built into
 * `factory`, which is not a problem. A missing custom agent is an error, and so is a malformed
 * local override of a default (checkAgentFiles reports it).
 *
 * Agent checks apply to a factory that runs agent work: one with an `agents/` directory, or a
 * workflow that extends a built-in template (whose stages are agents). A directory of examples
 * with neither, such as examples/, is not checked for agent files.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_AGENTS, parseAgent } from "@agentrail/agent-stage";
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
  const knownRouters = new Set(
    entriesOf(ws, "ModelRouter").flatMap((e) => (e.name ? [e.name] : [])),
  );
  for (const [name, file] of agentFiles(ws)) {
    const parsed = parseAgent(readFileSync(join(ws.root, "agents", `${name}.md`)), {
      file,
      name,
    });
    if (!parsed.ok) {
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
      continue;
    }
    if (parsed.value.meta.model !== undefined && parsed.value.meta.router !== undefined) {
      problems.push({
        severity: "error",
        code: "model-and-router",
        message: `agent ${JSON.stringify(name)} cannot set both 'model' and 'router'`,
        file,
        line: null,
        column: null,
        pointer: "/router",
      });
    }
    if (parsed.value.meta.router !== undefined && !knownRouters.has(parsed.value.meta.router)) {
      problems.push({
        severity: "error",
        code: "unknown-router",
        message: `unknown model router ${JSON.stringify(parsed.value.meta.router)}: no file in .factory/routers/ has that metadata.name`,
        file,
        line: null,
        column: null,
        pointer: "/router",
      });
    }
  }
}

/** Whether `name` is a default agent, which resolves to the embedded copy when no file exists. */
export function isDefaultAgent(name: string): boolean {
  return (DEFAULT_AGENTS as readonly string[]).includes(name);
}

/**
 * Every agent stage of a workflow, after `extends:`, names an agent that exists: a file in
 * agents/, or a default agent (built into `factory` when there is no file). A stage the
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
    if (id === undefined || name === undefined || hasTemplate(name)) continue;
    if (files.has(name) || isDefaultAgent(name)) continue;
    const i = own.findIndex((s) => isRec(s) && s.id === id);
    const declared = i === -1 ? undefined : (own[i] as Record<string, unknown>);
    const path =
      declared === undefined
        ? ["extends"]
        : ["spec", "stages", i, declared.agent === undefined ? "id" : "agent"];
    const known = [...new Set([...files.keys(), ...DEFAULT_AGENTS])].sort();
    r.add(
      entry,
      "error",
      "unknown-agent",
      `agent stage ${JSON.stringify(id)}${declared === undefined ? " (from the base template)" : ""} needs the agent ${JSON.stringify(name)}: ${ws.rootDisplay}/agents/${name}.md doesn't exist`,
      path,
      "value",
      {
        hint: `Create ${ws.rootDisplay}/agents/${name}.md, or set the stage's \`agent:\` to one that exists: ${known.map((k) => JSON.stringify(k)).join(", ")}.`,
      },
    );
  }
}

import { CANARIES, type Canary, findCanary, markerFor, type Source, sourceOf } from "./canaries.ts";
import type { Expect, ScenarioExpectations } from "./expectations.ts";

// ------------------------------------------------------------------- parsing

/** Claude Code `system/init` event. Fields follow the SDK reference (SDKSystemMessage). */
export interface ClaudeInit {
  type: "system";
  subtype: "init";
  tools?: string[];
  mcp_servers?: { name: string; status?: string }[];
  mcp_server_errors?: { name: string; type: string; message: string }[];
  slash_commands?: string[];
  skills?: string[];
  agents?: string[];
  plugins?: { name: string; path?: string }[];
  plugin_errors?: { plugin: string; type: string; message: string }[];
  [k: string]: unknown;
}

/** A line of the probe log: either `{"canary": "<id>"}` or a hook's stdin JSON. */
export interface ProbeLine {
  canary?: string;
  hook_event_name?: string;
  file_path?: string;
  [k: string]: unknown;
}

export function parseJsonLines(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      // Not JSON (for example a stray warning line): skip.
    }
  }
  return out;
}

export function findClaudeInit(events: unknown[]): ClaudeInit | undefined {
  for (const e of events) {
    if (typeof e === "object" && e !== null) {
      const r = e as Record<string, unknown>;
      if (r.type === "system" && r.subtype === "init") return e as ClaudeInit;
    }
  }
  return undefined;
}

export function parseProbeLog(text: string): ProbeLine[] {
  return parseJsonLines(text).filter((x): x is ProbeLine => typeof x === "object" && x !== null);
}

/** `codex mcp list --json` prints a JSON array of servers, each with a `name`. */
export function parseCodexMcpList(text: string): string[] {
  try {
    const v: unknown = JSON.parse(text);
    const list = Array.isArray(v)
      ? v
      : typeof v === "object" && v !== null && Array.isArray((v as { servers?: unknown }).servers)
        ? (v as { servers: unknown[] }).servers
        : [];
    return list
      .map((x) => (typeof x === "object" && x !== null ? (x as { name?: unknown }).name : x))
      .filter((n): n is string => typeof n === "string");
  } catch {
    return [];
  }
}

// --------------------------------------------------------------- observation

export interface Evidence {
  claudeInit?: ClaudeInit;
  probeLines?: ProbeLine[];
  /** Raw output of `codex debug prompt-input`. */
  codexPromptInput?: string;
  /** Server names from `codex mcp list --json`. */
  codexMcpNames?: string[];
}

export interface Observation {
  /** Evidence kinds this run produced. A canary whose source is missing is skipped, not failed. */
  collected: Set<Source>;
  seen: Set<string>;
  /** What `system/init` or `codex mcp list` listed, for the exact-set check. */
  listed: { skills: string[]; mcp: string[]; plugins: string[] };
}

function wordRegex(marker: string): RegExp {
  return new RegExp(`(^|[^A-Za-z0-9_])${marker}($|[^A-Za-z0-9_])`);
}

function bare(name: string): string {
  return name.replace(/^\//, "");
}

export function observe(evidence: Evidence, catalog: readonly Canary[] = CANARIES): Observation {
  const collected = new Set<Source>();
  const seen = new Set<string>();
  const init = evidence.claudeInit;
  const probe = evidence.probeLines;
  if (init) collected.add("claude-init");
  if (probe) {
    collected.add("claude-probe");
    collected.add("codex-probe");
  }
  if (evidence.codexPromptInput !== undefined) collected.add("codex-prompt");
  if (evidence.codexMcpNames) collected.add("codex-mcp");

  for (const c of catalog) {
    const ch = c.channel;
    let hit = false;
    switch (ch.kind) {
      case "init-skill":
        hit = (init?.skills ?? []).map(bare).includes(ch.name);
        break;
      case "init-command":
        hit = (init?.slash_commands ?? []).map(bare).includes(ch.name);
        break;
      case "init-agent":
        hit = (init?.agents ?? []).includes(ch.name);
        break;
      case "init-mcp":
        hit = (init?.mcp_servers ?? []).some((s) => s.name === ch.name);
        break;
      case "init-plugin":
        hit = (init?.plugins ?? []).some((p) => p.name === ch.name);
        break;
      case "instructions-loaded":
        hit = (probe ?? []).some(
          (l) =>
            l.hook_event_name === "InstructionsLoaded" &&
            typeof l.file_path === "string" &&
            l.file_path.endsWith(ch.pathSuffix),
        );
        break;
      case "probe-hook":
        hit = (probe ?? []).some((l) => l.canary === c.id);
        break;
      case "prompt-marker":
        hit = wordRegex(markerFor(c.id)).test(evidence.codexPromptInput ?? "");
        break;
      case "codex-mcp":
        hit = (evidence.codexMcpNames ?? []).includes(ch.name);
        break;
    }
    if (hit) seen.add(c.id);
  }

  const claudeSkills = (init?.skills ?? []).map(bare);
  return {
    collected,
    seen,
    listed: {
      skills: claudeSkills,
      mcp: init?.mcp_servers?.map((s) => s.name) ?? evidence.codexMcpNames ?? [],
      plugins: init?.plugins?.map((p) => p.name) ?? [],
    },
  };
}

// ---------------------------------------------------------------- comparison

export interface Mismatch {
  id: string;
  expected: Expect;
  observed: boolean;
  confidence: "documented" | "inferred";
  reason: string;
}

export interface Comparison {
  scenario: string;
  pass: boolean;
  mismatches: Mismatch[];
  /** Listed by the harness but not expected: only checked when the scenario is `exact`. */
  unexpected: { kind: "skill" | "mcp_server" | "plugin"; name: string }[];
  /** Canaries not checked, with the reason. */
  skipped: { id: string; why: string }[];
  /** `either` canaries and what happened, for the report. */
  informational: { id: string; observed: boolean }[];
  counts: { checked: number; passed: number; failed: number };
}

/** The names the scenario expects `system/init` (or `codex mcp list`) to list. */
export function expectedListed(exp: ScenarioExpectations): {
  skills: string[];
  mcp: string[];
  plugins: string[];
} {
  const out = { skills: [] as string[], mcp: [] as string[], plugins: [] as string[] };
  for (const [id, e] of Object.entries(exp.canaries)) {
    if (e.expect !== "loaded" && e.expect !== "either") continue;
    const ch = findCanary(id)?.channel;
    if (!ch) continue;
    if (ch.kind === "init-skill") out.skills.push(ch.name);
    else if (ch.kind === "init-mcp" || ch.kind === "codex-mcp") out.mcp.push(ch.name);
    else if (ch.kind === "init-plugin") out.plugins.push(ch.name);
  }
  return out;
}

export function compare(exp: ScenarioExpectations, obs: Observation): Comparison {
  const mismatches: Mismatch[] = [];
  const skipped: Comparison["skipped"] = [];
  const informational: Comparison["informational"] = [];
  let checked = 0;
  let passed = 0;

  for (const [id, e] of Object.entries(exp.canaries)) {
    const canary = findCanary(id);
    if (!canary) throw new Error(`expectation for unknown canary ${id}`);
    if (e.expect === "unobservable") {
      skipped.push({ id, why: e.reason });
      continue;
    }
    if (!obs.collected.has(sourceOf(canary))) {
      skipped.push({ id, why: `no ${sourceOf(canary)} evidence was collected` });
      continue;
    }
    const observed = obs.seen.has(id);
    if (e.expect === "either") {
      informational.push({ id, observed });
      continue;
    }
    checked += 1;
    const ok = e.expect === "loaded" ? observed : !observed;
    if (ok) passed += 1;
    else {
      mismatches.push({
        id,
        expected: e.expect,
        observed,
        confidence: e.confidence,
        reason: e.reason,
      });
    }
  }

  const unexpected: Comparison["unexpected"] = [];
  if (exp.exact) {
    const want = expectedListed(exp);
    const add = (
      kind: "skill" | "mcp_server" | "plugin",
      got: string[],
      allowed: string[],
    ): void => {
      for (const name of got) if (!allowed.includes(name)) unexpected.push({ kind, name });
    };
    if (obs.collected.has("claude-init")) {
      add("skill", obs.listed.skills, want.skills);
      add("plugin", obs.listed.plugins, want.plugins);
    }
    if (obs.collected.has("claude-init") || obs.collected.has("codex-mcp")) {
      add("mcp_server", obs.listed.mcp, want.mcp);
    }
  }

  return {
    scenario: exp.scenario,
    pass: mismatches.length === 0 && unexpected.length === 0,
    mismatches,
    unexpected,
    skipped,
    informational,
    counts: { checked, passed, failed: checked - passed },
  };
}

export function formatComparison(c: Comparison): string {
  const lines = [
    `${c.pass ? "PASS" : "FAIL"} ${c.scenario}: ${c.counts.passed}/${c.counts.checked} checked, ${c.skipped.length} skipped, ${c.informational.length} informational`,
  ];
  for (const m of c.mismatches) {
    lines.push(
      `  - ${m.id}: expected ${m.expected}, ${m.observed ? "seen" : "not seen"} (${m.confidence}) ${m.reason}`,
    );
  }
  for (const u of c.unexpected) lines.push(`  - unexpected ${u.kind}: ${u.name}`);
  return lines.join("\n");
}

// ------------------------------------------------------------ environment probe

const SECRET_NAME = /(API_KEY|SECRET|PASSWORD|AUTH_TOKEN|ACCESS_TOKEN|_TOKEN)$/i;
const TOKEN_VARS = new Set(["ANTHROPIC_API_KEY", "CODEX_API_KEY", "OPENAI_API_KEY"]);

/**
 * The probe hook logs the names of the environment variables the harness's own process tree
 * sees, plus the first six characters of ANTHROPIC_API_KEY. Returns what is wrong, if anything.
 * A model key must never be there: the key variable may exist, but only holding `sfrun_…`.
 */
export function checkEnvProbe(lines: ProbeLine[]): string[] {
  const issues: string[] = [];
  const checks = lines
    .map((l) => l.env_check)
    .filter(
      (c): c is { names?: unknown; key_prefix?: unknown } => typeof c === "object" && c !== null,
    );
  if (checks.length === 0) return ["no env_check line in the probe log"];
  for (const c of checks) {
    const names = typeof c.names === "string" ? c.names.split(/\s+/).filter(Boolean) : [];
    for (const n of names) {
      if (SECRET_NAME.test(n) && !TOKEN_VARS.has(n))
        issues.push(`secret-shaped variable visible: ${n}`);
    }
    if (c.key_prefix !== "sfrun_") {
      issues.push(`ANTHROPIC_API_KEY does not start with sfrun_ (saw "${String(c.key_prefix)}")`);
    }
  }
  return issues;
}

/** True if any real key value appears in the text. Used on everything a harness printed. */
export function leaksKey(text: string, realKeys: string[]): boolean {
  return realKeys.some((k) => k.length >= 8 && text.includes(k));
}

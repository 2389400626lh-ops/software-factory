import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { CANARIES, markerFor } from "./canaries.ts";
import type { Scenario } from "./scenarios.ts";

export const CANARY_ROOT = fileURLToPath(new URL("../canary/", import.meta.url));

/** Files in canary/ that are support files, not canaries. */
const SUPPORT_FILES = new Set([
  "repo/packages/app/README.md",
  "factory/claude-config-dir/settings.json",
]);

function walk(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, base));
    else out.push(relative(base, p));
  }
  return out;
}

export interface FixtureReport {
  ok: boolean;
  problems: string[];
  warnings: string[];
  files: number;
}

const KEY_LIKE = /sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}/;

/** Checks the canary fixture is complete, harmless and parseable. */
export function validateFixture(root = CANARY_ROOT): FixtureReport {
  const problems: string[] = [];
  const warnings: string[] = [];
  const markers = new Map<string, string>();

  for (const c of CANARIES) {
    const marker = markerFor(c.id);
    const prev = markers.get(marker);
    if (prev) problems.push(`marker ${marker} is used by both ${prev} and ${c.id}`);
    markers.set(marker, c.id);

    const path = join(root, c.file);
    if (!existsSync(path)) {
      problems.push(`${c.id}: missing file canary/${c.file}`);
      continue;
    }
    const text = readFileSync(path, "utf8");
    const needle = c.channel.kind === "probe-hook" ? c.id : marker;
    // Word-boundary check, so CANARY_X_MD does not match inside CANARY_X_MD_NESTED.
    const re = new RegExp(`(^|[^A-Za-z0-9_])${needle.replace(/\./g, "\\.")}($|[^A-Za-z0-9_])`);
    if (!re.test(text)) problems.push(`${c.id}: canary/${c.file} does not contain ${needle}`);
  }

  const catalogued = new Set(CANARIES.map((c) => c.file));
  const files = existsSync(root) ? walk(root) : [];
  for (const f of files) {
    const full = join(root, f);
    const text = readFileSync(full, "utf8");
    if (KEY_LIKE.test(text)) problems.push(`canary/${f} contains something shaped like a real key`);
    if (f.endsWith(".json")) {
      try {
        JSON.parse(text);
      } catch (err) {
        problems.push(`canary/${f} is not valid JSON: ${(err as Error).message}`);
      }
    }
    if (!catalogued.has(f) && !SUPPORT_FILES.has(f)) warnings.push(`canary/${f} is in no canary`);
  }
  return { ok: problems.length === 0, problems, warnings, files: files.length };
}

// ------------------------------------------------------------ building a run

export interface ScenarioPaths {
  root: string;
  repo: string;
  extra: string;
  /** Present only when the scenario uses the developer-home stand-in as HOME. */
  devhome: string;
  runhome: string;
  home: string;
  /** Run-owned CLAUDE_CONFIG_DIR (Claude) */
  cc: string;
  /** Run-owned CODEX_HOME directory (Codex): where the factory's files live, and what CODEX_HOME points at when set. */
  codexHome: string;
  factory: string;
  probeLog: string;
  evidence: string;
}

function copyDir(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  cpSync(from, to, { recursive: true });
}

export function pathsFor(s: Scenario, outRoot: string): ScenarioPaths {
  const root = join(outRoot, s.id);
  const devhome = join(root, "devhome");
  const runhome = join(root, "runhome");
  const home = s.home === "dev" ? devhome : runhome;
  const codexHome =
    s.harness === "codex" && s.codexHome === "run" ? join(root, "codex") : join(home, ".codex");
  return {
    root,
    repo: join(root, "repo"),
    extra: join(root, "extra"),
    devhome,
    runhome,
    home,
    cc: join(root, "cc"),
    codexHome,
    factory: join(root, "factory"),
    probeLog: join(root, "probe.jsonl"),
    evidence: join(root, "evidence"),
  };
}

function git(args: string[], cwd: string): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

/**
 * Builds the filesystem for one scenario under `outRoot/<scenario id>`. It copies the canary
 * repo and `git init`s it (so the project root is the canary repo, not the checkout around
 * it), then lays out whichever homes the scenario uses. Nothing here starts an agent.
 */
export function buildScenario(
  s: Scenario,
  outRoot: string,
  fixtureRoot = CANARY_ROOT,
): ScenarioPaths {
  const p = pathsFor(s, outRoot);
  rmSync(p.root, { recursive: true, force: true });
  mkdirSync(p.root, { recursive: true });
  mkdirSync(p.evidence, { recursive: true });
  writeFileSync(p.probeLog, "");

  copyDir(join(fixtureRoot, "repo"), p.repo);
  git(["init", "-q", "-b", "main"], p.repo);
  copyDir(join(fixtureRoot, "extra"), p.extra);

  if (s.home === "dev") copyDir(join(fixtureRoot, "devhome"), p.devhome);
  else mkdirSync(p.runhome, { recursive: true });

  mkdirSync(p.factory, { recursive: true });
  cpSync(join(fixtureRoot, "factory/mcp.json"), join(p.factory, "mcp.json"));
  cpSync(join(fixtureRoot, "factory/probe-settings.json"), join(p.factory, "probe-settings.json"));
  copyDir(join(fixtureRoot, "factory/skillpack"), join(p.factory, "skillpack"));

  if (s.harness === "claude" && s.configDir === "run") {
    copyDir(join(fixtureRoot, "factory/claude-config-dir"), p.cc);
  }
  if (s.harness === "codex" && s.factoryHome) {
    copyDir(join(fixtureRoot, "factory/codex-home"), p.codexHome);
    // Only a throwaway HOME gets skills. The developer's real home is never written to.
    if (s.home === "throwaway") {
      copyDir(join(fixtureRoot, "factory/codex-skills"), join(p.runhome, ".agents/skills"));
    }
  }
  return p;
}

/** Paths of every SKILL.md under any `.agents/skills` directory in the repo, for `skills.config` entries. */
export function findRepoSkills(repo: string): string[] {
  return walk(repo)
    .filter((f) => /(^|\/)\.agents\/skills\/[^/]+\/SKILL\.md$/.test(f) && !f.startsWith(".git/"))
    .map((f) => join(repo, f));
}

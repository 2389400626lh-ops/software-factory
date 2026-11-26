/**
 * Keeps docs/quickstart.md true: every `factory …` line in its `sh` code blocks must be accepted
 * by the CLI's argument parser. A renamed flag or command fails here instead of in a new user's
 * terminal.
 *
 * The lines are split into words the way a shell would for the simple commands the doc uses
 * (quotes, backslashes, comments, `VAR=value` in front). Anything fancier (pipes, `&&`,
 * redirection, `$(…)`) is refused, so the doc keeps its commands copy-pasteable one by one.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CredentialStore } from "@agentrail/github-app";
import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { githubApp } from "../src/github-app.ts";

const DOC = join(import.meta.dirname, "..", "..", "..", "docs", "quickstart.md");

/** Fixed values for the doc's placeholders. A new placeholder must be added here. */
const PLACEHOLDERS: Record<string, string> = {
  "<org>": "acme",
  "<your-login>": "octocat",
  "<owner>/<repo>": "acme/app",
  "<number>": "42",
  "<slug>": "agentrail-factory-0a1b2c3d",
};

/** Every line of every ```sh block, with its line number in the file. */
export function shellLines(markdown: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let fence: string | undefined;
  let pending: { line: number; text: string } | undefined;
  markdown.split("\n").forEach((raw, index) => {
    const trimmed = raw.trim();
    if (fence === undefined) {
      const open = trimmed.match(/^(`{3,}|~{3,})\s*(\S*)/);
      if (open) fence = open[2] === "sh" ? (open[1] as string) : `skip:${open[1]}`;
      return;
    }
    const closer = fence.startsWith("skip:") ? fence.slice(5) : fence;
    if (trimmed.startsWith(closer) && trimmed.slice(closer.length).trim() === "") {
      fence = undefined;
      return;
    }
    if (fence.startsWith("skip:")) return;
    // A trailing backslash continues the command on the next line.
    const joined = pending ? { line: pending.line, text: `${pending.text} ${trimmed}` } : undefined;
    const current = joined ?? { line: index + 1, text: trimmed };
    if (current.text.endsWith("\\")) {
      pending = { line: current.line, text: current.text.slice(0, -1).trimEnd() };
      return;
    }
    pending = undefined;
    out.push(current);
  });
  return out;
}

/** Splits a command line into words, like sh for quotes, backslashes and comments. */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (c === " " || c === "\t") {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (c === "#" && word === undefined) {
      break;
    } else if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) throw new Error(`unterminated ' in: ${line}`);
      word = (word ?? "") + line.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      let value = "";
      let j = i + 1;
      for (; j < line.length && line[j] !== '"'; j++) {
        if (line[j] === "$" || line[j] === "`")
          throw new Error(`expansion inside double quotes isn't supported: ${line}`);
        if (line[j] === "\\" && j + 1 < line.length && '"\\$`'.includes(line[j + 1] as string)) j++;
        value += line[j];
      }
      if (j >= line.length) throw new Error(`unterminated " in: ${line}`);
      word = (word ?? "") + value;
      i = j;
    } else if (c === "\\") {
      if (i + 1 < line.length) word = (word ?? "") + line[++i];
    } else if ("|&;<>()$`".includes(c)) {
      throw new Error(`keep quickstart commands simple; found ${c} in: ${line}`);
    } else {
      word = (word ?? "") + c;
    }
  }
  if (word !== undefined) words.push(word);
  return words;
}

/**
 * The argv of a `factory` command line, or undefined for any other line: drops a `$ ` prompt and
 * `NAME=value` assignments in front, and replaces placeholders.
 */
export function factoryArgv(text: string): string[] | undefined {
  let line = text.replace(/^\$\s+/, "");
  if (line.startsWith("#")) return undefined;
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(line)) {
    const assignment = line.match(/^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S)*\s+/);
    if (!assignment) return undefined;
    line = line.slice(assignment[0].length);
  }
  if (!line.startsWith("factory ") && line !== "factory") return undefined;
  for (const [placeholder, value] of Object.entries(PLACEHOLDERS))
    line = line.split(placeholder).join(value);
  const unknown = line.match(/<[^<>\s]+>/);
  if (unknown)
    throw new Error(
      `placeholder ${unknown[0]} has no fixed value; add it to PLACEHOLDERS in quickstart-doc.test.ts`,
    );
  return shellWords(line).slice(1);
}

/** An empty credential store: nothing stored, nothing written. */
const emptyStore: CredentialStore = {
  put: async () => ({ ok: true, value: undefined }),
  get: async () => ({
    ok: false,
    error: { code: "not_found", message: "no app" },
  }),
  list: async () => ({ ok: true, value: { apps: [], problems: [] } }),
  delete: async () => ({ ok: true, value: false }),
} as unknown as CredentialStore;

/**
 * Whether `factory github-app …` accepts its arguments. parseArgs passes them through untouched,
 * so this runs the command itself: with an empty store, and for `create` a "browser" that answers
 * the loopback start page with a callback whose state can't match. The flow then refuses it
 * before anything reaches GitHub, and the command ends with 1 (failed), not 2 (usage).
 */
async function githubAppAccepts(argv: string[]): Promise<{ ok: boolean; err: string }> {
  let err = "";
  const code = await githubApp(argv, {
    store: emptyStore,
    openBrowser: async (url) => {
      const callback = new URL("/callback?state=quickstart-doc-test&code=none", url);
      await fetch(callback).then((r) => r.text());
    },
    out: () => undefined,
    err: (line) => {
      err += `${line}\n`;
    },
  });
  return { ok: code !== 2, err };
}

const markdown = readFileSync(DOC, "utf8");
const commands = shellLines(markdown).flatMap(({ line, text }) => {
  const argv = factoryArgv(text);
  return argv ? [{ line, text, argv }] : [];
});

describe("docs/quickstart.md", () => {
  it("has factory commands to check", () => {
    expect(commands.length).toBeGreaterThan(0);
    // The path itself: a refactor that loses one of these steps should fail here.
    const used = new Set(commands.map((c) => c.argv[0]));
    for (const command of ["init", "validate", "simulate", "github-app", "up"])
      expect(used, `no \`factory ${command}\` in the quickstart`).toContain(command);
  });

  it("uses only commands the CLI's parser accepts", async () => {
    const refused: string[] = [];
    for (const { line, text, argv } of commands) {
      const parsed = parseArgs(argv);
      const asksForHelp = argv.some((a) => a === "--help" || a === "-h");
      const asksForVersion = argv[0] === "--version" || argv[0] === "-v";
      if (parsed.command === "error") refused.push(`line ${line}: ${text}\n  ${parsed.message}`);
      else if (parsed.command === "help" && !asksForHelp)
        refused.push(`line ${line}: ${text}\n  parsed as a request for help`);
      else if (parsed.command === "version" && !asksForVersion)
        refused.push(`line ${line}: ${text}\n  parsed as a request for the version`);
      else if (parsed.command === "github-app") {
        const app = await githubAppAccepts(parsed.argv);
        if (!app.ok) refused.push(`line ${line}: ${text}\n  ${app.err.trim()}`);
      }
    }
    expect(refused).toEqual([]);
  });
});

describe("the quickstart's shell reader", () => {
  it("reads only sh blocks, joins continued lines and keeps line numbers", () => {
    const md = [
      "```sh",
      "factory init \\",
      "  --dry-run",
      "```",
      "```yaml",
      "factory: not a command",
      "```",
      "  ```sh",
      "  $ factory validate",
      "  ```",
    ].join("\n");
    expect(shellLines(md)).toEqual([
      { line: 2, text: "factory init --dry-run" },
      { line: 9, text: "$ factory validate" },
    ]);
  });

  it("drops prompts, assignments and comments, and splits quotes like sh", () => {
    expect(factoryArgv('$ factory simulate --title "Fix the typo" # try it')).toEqual([
      "simulate",
      "--title",
      "Fix the typo",
    ]);
    expect(factoryArgv("ANTHROPIC_API_KEY=… factory up --agents --owner <your-login>")).toEqual([
      "up",
      "--agents",
      "--owner",
      "octocat",
    ]);
    expect(factoryArgv("A='x y' B=1 factory validate")).toEqual(["validate"]);
    expect(factoryArgv("docker build -t x .")).toBeUndefined();
    expect(factoryArgv("# factory init")).toBeUndefined();
    expect(shellWords(`a 'b c'd "e \\"f\\"" g\\ h`)).toEqual(["a", "b cd", 'e "f"', "g h"]);
  });

  it("refuses what it can't read the way a shell would", () => {
    expect(() => factoryArgv("factory validate | head")).toThrow(/keep quickstart commands/);
    expect(() => factoryArgv("factory init <dir>")).toThrow(/placeholder <dir>/);
    expect(() => shellWords('factory "unterminated')).toThrow(/unterminated/);
  });

  it("tells a github-app usage error from a refused setup", async () => {
    expect((await githubAppAccepts(["create", "--preset", "1c"])).ok).toBe(false);
    expect((await githubAppAccepts(["create", "--colour", "blue"])).ok).toBe(false);
    expect((await githubAppAccepts(["create", "--preset", "1b"])).ok).toBe(true);
    expect((await githubAppAccepts(["list"])).ok).toBe(true);
  });
});

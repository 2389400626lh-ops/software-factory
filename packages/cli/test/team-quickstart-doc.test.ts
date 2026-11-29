import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validate } from "@agentrail/contracts";
import { parsePriceTable } from "@agentrail/model-proxy";
import { FACTORY_CAPABILITY, nodeGrants } from "@agentrail/sync";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseArgs } from "../src/args.ts";

const docs = join(import.meta.dirname, "../../../docs");
const netSource = join(docs, "../go/factory-net/cmd/factory-net");
const guide = "team-quickstart.md";
const files = [
  guide,
  "runbooks/coordinator-restart.md",
  "runbooks/worker-offline.md",
  "runbooks/upgrade.md",
  "runbooks/backups.md",
];

function blocks(doc: string, language: string) {
  return [...doc.matchAll(/^ *```(\w+) *\n([\s\S]*?)^ *``` *$/gm)]
    .filter((match) => match[1] === language)
    .map((match) => match[2] ?? "");
}

function shellLines(file: string) {
  const doc = readFileSync(join(docs, file), "utf8");
  return blocks(doc, "sh").flatMap((block) => block.split("\n").map((line) => line.trim()));
}

/** Reads flag registrations in a Go command, including registrations that take a pointer. */
function goFlags(file: string, func: string) {
  const source = readFileSync(join(netSource, file), "utf8");
  const [, tail] = source.split(`\nfunc ${func}(`);
  if (!tail) throw new Error(`Can't find ${func} in ${file}`);
  const body = tail.split("\nfunc ")[0] ?? "";
  return [...body.matchAll(/\bfs\.\w+\(\s*(?:[^",\n]+,\s*)?"([^"]+)"/g)].map(([, flag]) => flag);
}

function netFlagValue(args: readonly string[], flag: string) {
  for (const [index, arg] of args.entries()) {
    if (arg === flag) return args[index + 1];
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

describe("team quickstart and runbooks", () => {
  it("uses commands and flags accepted by the real CLI parsers", () => {
    const used = new Set<string>();
    const refused: string[] = [];
    for (const file of files) {
      for (const command of shellLines(file)) {
        if (!/^factory(?:\s|$)/.test(command)) continue;
        // Keep Factory examples on one line, with literal arguments. No shell expansion.
        if (/["'`$\\|&;<>()#]/.test(command)) {
          refused.push(`${file}: use literal arguments on one line: ${command}`);
          continue;
        }
        const argv = command.split(/\s+/).slice(1);
        const parsed = parseArgs(argv);
        if (parsed.command === "error") refused.push(`${file}: ${command}\n  ${parsed.message}`);
        else if (parsed.command === "help" && !argv.includes("--help"))
          refused.push(`${file}: ${command}\n  parsed as help`);
        else if (parsed.command === "version" && argv[0] !== "--version")
          refused.push(`${file}: ${command}\n  parsed as version`);
        else if (parsed.command === "github-app")
          refused.push(`${file}: add subcommand validation for ${command}`);
        else if (parsed.command === "team" || parsed.command === "team-policy")
          used.add(`${parsed.command} ${parsed.args.sub}`);
        else used.add(parsed.command);
      }
    }
    expect(refused).toEqual([]);
    for (const command of [
      "up",
      "worker",
      "replica",
      "login",
      "validate",
      "team init",
      "team add",
      "team bind",
      "team group",
      "team-policy show",
      "team-policy set",
    ])
      expect(used).toContain(command);
  });

  it("uses factory-net flags registered for each command and fixes the coordinator Git port", () => {
    const nodeFlags = new Set([...goFlags("main.go", "runNode"), ...goFlags("git.go", "gitFlags")]);
    const relayFlags = new Set(goFlags("relay.go", "runRelay"));
    const nodeArgsBySocket = new Map<string, string[]>();
    const refused: string[] = [];
    for (const file of [...files, "design-partners.md", "../README.md", "../CHANGELOG.md"]) {
      for (const line of shellLines(file)) {
        if (!/^factory-net(?:\s|$)/.test(line)) continue;
        // The examples are single lines, with "$PWD/..." for paths relative to the clone.
        const literal = line.replaceAll(/"\$PWD\/([^"]+)"/g, "$1");
        if (/["'`$\\|&;<>()#]/.test(literal)) {
          refused.push(`${file}: use simple factory-net arguments on one line: ${line}`);
          continue;
        }
        const [, command, ...args] = literal.split(/\s+/);
        const flags = command === "node" ? nodeFlags : command === "relay" ? relayFlags : undefined;
        if (!flags) {
          refused.push(`${file}: unknown factory-net command: ${command}`);
          continue;
        }
        for (const arg of args) {
          if (!arg.startsWith("-")) continue;
          const name = arg.replace(/^--?/, "").split("=")[0];
          if (!flags.has(name)) refused.push(`${file}: factory-net ${command} has no flag ${arg}`);
        }
        if (command === "node") {
          const state = netFlagValue(args, "--state-dir");
          const socket =
            netFlagValue(args, "--socket") ?? (state && join(state, "factory-net.sock"));
          if (socket) nodeArgsBySocket.set(socket, args);
        }
      }
    }
    expect(refused).toEqual([]);

    const coordinators = shellLines(guide)
      .filter((line) => line.startsWith("factory up "))
      .map((line) => parseArgs(line.split(/\s+/).slice(1)))
      .flatMap((parsed) =>
        parsed.command === "up" && parsed.args.serveWorkers && parsed.args.tailnetSocket
          ? [parsed.args.tailnetSocket]
          : [],
      );
    expect(coordinators.length).toBeGreaterThan(0);
    for (const socket of new Set(coordinators)) {
      const args = nodeArgsBySocket.get(socket);
      expect(args, `the coordinator needs a factory-net node serving ${socket}`).toBeDefined();
      const port = netFlagValue(args ?? [], "--git-port");
      expect(
        port ?? "",
        `the coordinator node serving ${socket} needs a nonzero --git-port`,
      ).toMatch(/^[1-9]\d{0,4}$/);
      expect(Number(port)).toBeLessThanOrEqual(65535);
    }
  });

  it("validates the Factory and TeamPolicy YAML with the real schemas", () => {
    const yaml = files.flatMap((file) => blocks(readFileSync(join(docs, file), "utf8"), "yaml"));
    const kinds: string[] = [];
    for (const block of yaml) {
      const value: unknown = parse(block);
      const kind = (value as { kind?: unknown } | null)?.kind;
      if (kind !== "Factory" && kind !== "TeamPolicy")
        throw new Error(`Unknown schema for example: ${block}`);
      const checked = validate(kind, value);
      expect(checked.ok, JSON.stringify(checked)).toBe(true);
      kinds.push(kind);
    }
    expect(kinds).toEqual(["TeamPolicy", "Factory"]);
  });

  it("validates the model prices and reads the worker grant in the tailnet example", () => {
    const [tailnet, prices, ...extra] = blocks(readFileSync(join(docs, guide), "utf8"), "json");
    expect(extra).toEqual([]);
    expect(parsePriceTable(JSON.parse(prices ?? ""))).toMatchObject({ ok: true });
    // The control server validates the surrounding policy when the owner saves it.
    const policy = JSON.parse(tailnet ?? "");
    const grant = policy.grants.find((entry: { src: string[] }) =>
      entry.src.includes("tag:factory-worker"),
    );
    expect(grant.dst).toEqual(["tag:factory-coordinator"]);
    expect(grant.ip).toEqual(["tcp:7350", "tcp:7351"]);
    expect(grant.app[FACTORY_CAPABILITY]).toEqual([{ role: "worker", pools: ["local"] }]);
    expect(nodeGrants(grant.app)).toEqual([{ role: "worker", pools: ["local"] }]);
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validate } from "@agentrail/contracts";
import { parsePriceTable } from "@agentrail/model-proxy";
import { FACTORY_CAPABILITY, nodeGrants } from "@agentrail/sync";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseArgs } from "../src/args.ts";

const docs = join(import.meta.dirname, "../../../docs");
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

describe("team quickstart and runbooks", () => {
  it("uses commands and flags accepted by the real CLI parsers", () => {
    const used = new Set<string>();
    const refused: string[] = [];
    for (const file of files) {
      const doc = readFileSync(join(docs, file), "utf8");
      for (const block of blocks(doc, "sh")) {
        for (const line of block.split("\n")) {
          const command = line.trim();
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

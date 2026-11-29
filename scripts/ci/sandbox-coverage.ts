import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { root } from "./test-shard.ts";

// These switches select sandbox, red-team, or explicitly lead-run cases.
const knownGates = new Set([
  "SANDBOX_REFERENCE_TESTS",
  "MCP_UP_SUITE",
  "MCP_GATEWAY_SUITE",
  "SF_P2_41_PREVIEW_IMAGE",
  "SF_P2_41_SSH_PREVIEW",
  "REDTEAM_SUITE",
  "REDTEAM_FINDINGS",
]);
const fixture =
  /\b(?:SANDBOX_REFERENCE_TESTS|SANDBOX_SSH_\w+|MCP_UP_SUITE|SF_P2_41_(?:SSH_PREVIEW|PREVIEW_IMAGE))\b|up-ssh-fixture\.ts/;
const provider = /\bcreate(?:Docker|Ssh)Provider\s*\(/;
const relativeImport = /\b(?:from\s*|import\s*(?:\(\s*)?)["'](\.\.?\/[^"'\r\n]+)["']/g;

function callsCommand(source: string, dataCall?: string): boolean {
  const bindings =
    /\bconst\s+([A-Za-z_$][\w$]*)(?:\s*:[^=\n]+)?\s*=\s*(["'`])(?:docker|ssh)\2(?=\s*(?:as const\b|[;,}\n]|$))/g;
  const commands = new Set(Array.from(source.matchAll(bindings), ([, name]) => name));
  // Leave the closing parenthesis available for calls like promisify(execFile)(...).
  const calls =
    /([\w$.]+|[)\]>])\s*\(\s*(?:(["'`])(?:docker|ssh)\2|([A-Za-z_$][\w$]*))\s*(?=([,)]))/g;
  return Array.from(source.matchAll(calls)).some(([, callee, literal, name, delimiter]) => {
    if (callee === dataCall && delimiter === ")") return false;
    return literal !== undefined || commands.has(name);
  });
}

function reachableSources(start: string, cache: Map<string, string>): Map<string, string> {
  const sources = new Map<string, string>();
  let paths = new Set([start]);
  for (let depth = 0; depth <= 3; depth++) {
    const next = new Set<string>();
    for (const path of paths) {
      if (sources.has(path)) continue;
      let source = cache.get(path);
      if (source === undefined) {
        const absolute = join(root, path);
        if (!statSync(absolute, { throwIfNoEntry: false })?.isFile()) continue;
        source = readFileSync(absolute, "utf8");
        cache.set(path, source);
      }
      sources.set(path, source);
      for (const [, specifier] of source.matchAll(relativeImport)) {
        if (specifier) next.add(join(dirname(path), specifier));
      }
    }
    paths = next;
  }
  return sources;
}

export function checkFixtureCoverage(discovered: Set<string>, covered: Set<string>): void {
  // A plain entry exempts imported command markers. A named entry exempts
  // one local one-argument helper that uses the literal as fixture data.
  const exemptions = new Map<string, string | undefined>();
  const listing = readFileSync(join(root, "scripts/ci/sandbox-exempt.txt"), "utf8");
  for (const line of listing.split("\n")) {
    if (!line.trim()) continue;
    const [, file, dataCall] = /^(\S+)(?: ([A-Za-z_$][\w$]*))? # \S/.exec(line.trim()) ?? [];
    if (!file || !discovered.has(file) || covered.has(file) || exemptions.has(file)) {
      throw new Error(`Invalid or duplicate sandbox exemption: ${line}`);
    }
    exemptions.set(file, dataCall);
  }

  const cache = new Map<string, string>();
  const checkedGates = new Set<string>();
  for (const file of discovered) {
    const sources = reachableSources(file, cache);
    for (const [path, source] of sources) {
      if (checkedGates.has(path)) continue;
      checkedGates.add(path);
      const gate =
        /\bprocess\.env\.([A-Z][A-Z0-9_]*_(?:SUITE|TESTS|PREVIEW|PREVIEW_IMAGE|FINDINGS))\b/g;
      for (const [, name] of source.matchAll(gate)) {
        if (name && !knownGates.has(name)) {
          throw new Error(`Unclassified integration gate ${name}: ${path}`);
        }
      }
    }
    if (covered.has(file)) continue;
    const testSource = sources.get(file) ?? "";
    // The separate red-team job enables its own cases. Production Docker APIs
    // can be mocked, so inspect production imports only for fixture gates.
    const redteam =
      file.startsWith("packages/redteam/test/") && testSource.includes("process.env.REDTEAM_SUITE");
    const dataCall = exemptions.get(file);
    const scanImportedCommands = !exemptions.has(file) || dataCall !== undefined;
    for (const [path, source] of sources) {
      const scanCommands = path === file || (scanImportedCommands && path.includes("/test/"));
      if (
        fixture.test(source) ||
        (!redteam &&
          scanCommands &&
          (provider.test(source) || callsCommand(source, path === file ? dataCall : undefined)))
      ) {
        throw new Error(
          `Docker/SSH test missing from sandbox-test-files.txt: ${file} (via ${path})`,
        );
      }
    }
  }
}

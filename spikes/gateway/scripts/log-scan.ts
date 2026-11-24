/**
 * Scans container logs for token and key material, and is the only way
 * `run.sh` ever prints container output.
 *
 *   bun scripts/log-scan.ts                  scan every sf-p0-08-* container; exit 1 on a finding
 *   bun scripts/log-scan.ts --diagnostics    after a failed run: the same scan, then the last
 *                                            lines of each clean container, redacted. Exit 0.
 *   bun scripts/log-scan.ts --grep <text> [--tail <n>] <container>
 *                                            print matching lines of one container, redacted
 *
 * A finding is reported as a service, a category and a count. The text that
 * matched is never printed: a diagnostic must not publish the secret it found.
 * A container with a finding gets no log lines printed at all, because a
 * pattern that caught one secret may have missed its neighbour.
 */
import { spawnSync } from "node:child_process";

export interface SecretPattern {
  readonly category: string;
  readonly pattern: RegExp;
}

/** What must never appear in a log. Every pattern is global, for counting and replacing. */
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  // Run tokens, upstream access tokens, client assertions, admin commands.
  { category: "jwt", pattern: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g },
  // The simulated authorization server's refresh tokens.
  { category: "refresh_token", pattern: /sim_rt_[0-9a-f]{8,}/g },
  {
    category: "private_key_pem",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[A-Za-z0-9+/=\s\\n-]*/g,
  },
  // The private exponent of a JWK.
  { category: "private_jwk", pattern: /"d"\s*:\s*"[^"]*"/g },
  { category: "bearer_credential", pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g },
  { category: "session_key", pattern: /SESSION_KEY\s*[=:]\s*"?[0-9a-fA-F]{16,}/g },
];

/** Counts findings per category. Reports no text. */
export function scan(text: string): Record<string, number> {
  const found: Record<string, number> = {};
  for (const { category, pattern } of SECRET_PATTERNS) {
    const count = text.match(pattern)?.length ?? 0;
    if (count > 0) found[category] = count;
  }
  return found;
}

/** Replaces every finding with a marker naming its category. */
export function redact(text: string): string {
  let out = text;
  for (const { category, pattern } of SECRET_PATTERNS) {
    out = out.replace(pattern, `[REDACTED ${category}]`);
  }
  return out;
}

const MAX_LINE = 600;

/** The last `count` lines, redacted and cut to a sane width. */
export function redactedTail(text: string, count: number): string[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-count)
    .map((line) => {
      const safe = redact(line);
      return safe.length > MAX_LINE ? `${safe.slice(0, MAX_LINE)} [...]` : safe;
    });
}

export interface ContainerReport {
  readonly container: string;
  readonly lines: number;
  readonly findings: Record<string, number>;
}

export function report(container: string, text: string): ContainerReport {
  return { container, lines: text.split("\n").length - 1, findings: scan(text) };
}

function docker(args: readonly string[]): string | undefined {
  const result = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return result.status === 0 ? `${result.stdout}${result.stderr}` : undefined;
}

function containers(): string[] {
  const names = docker(["ps", "-a", "--filter", "name=^sf-p0-08-", "--format", "{{.Names}}"]);
  return (names ?? "")
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name !== "")
    .sort();
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function main(): number {
  const grep = option("grep");
  if (grep !== undefined) {
    // One container's matching lines, for the bearer-token sample in run.sh.
    const container = process.argv.at(-1) ?? "";
    const text = docker(["logs", container]) ?? "";
    if (Object.keys(scan(text)).length > 0) {
      console.log(`${container}: log lines withheld (token or key material found)`);
      return 1;
    }
    const matching = text.split("\n").filter((line) => line.includes(grep));
    for (const line of redactedTail(matching.join("\n"), Number(option("tail") ?? "4"))) {
      console.log(line);
    }
    console.log(`... ${matching.length} matching line(s) in ${container}`);
    return 0;
  }

  const diagnostics = process.argv.includes("--diagnostics");
  const tail = Number(option("tail") ?? "30");
  const names = containers();
  const logs = new Map(names.map((name) => [name, docker(["logs", name]) ?? ""]));
  const reports = names.map((name) => report(name, logs.get(name) ?? ""));
  const dirty = reports.filter((entry) => Object.keys(entry.findings).length > 0);

  const total = reports.reduce((sum, entry) => sum + entry.lines, 0);
  console.log(`scanned ${total} log lines from ${reports.length} containers`);
  for (const entry of dirty) {
    for (const [category, count] of Object.entries(entry.findings)) {
      console.log(`  FOUND  ${entry.container}: ${count} x ${category}`);
    }
  }
  if (dirty.length === 0) {
    console.log(
      "none found (JWTs, refresh tokens, private keys, bearer credentials, session keys)",
    );
  }

  if (diagnostics) {
    for (const entry of reports) {
      console.log(`\n--- ${entry.container} (${entry.lines} lines)`);
      if (Object.keys(entry.findings).length > 0) {
        console.log("log lines withheld: token or key material was found in this container's log");
        continue;
      }
      for (const line of redactedTail(logs.get(entry.container) ?? "", tail)) console.log(line);
    }
    return 0;
  }
  if (reports.length === 0) {
    console.error("no sf-p0-08-* containers to scan");
    return 1;
  }
  if (dirty.length > 0) {
    console.error("token or key material found in container logs");
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exit(main());

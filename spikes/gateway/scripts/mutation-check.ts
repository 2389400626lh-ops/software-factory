/**
 * Mutation check: break one security control at a time and confirm the tests
 * notice. A negative test that still passes with its control removed proves
 * nothing, so this is the evidence that each test in the ADR's threat table is
 * load-bearing.
 *
 * Needs the stack from ../run.sh to be up (run.sh --mutations does that).
 * Every file is restored afterwards, also on failure.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const SPIKE = new URL("../", import.meta.url).pathname;
const REPO = new URL("../../../", import.meta.url).pathname;

interface Edit {
  /** Path from the repo root. */
  readonly file: string;
  readonly find: string;
  readonly replace: string;
  /** Replace every occurrence instead of exactly one. */
  readonly all?: boolean;
}

interface Mutation {
  /** The control being removed. */
  readonly name: string;
  /**
   * Usually one edit. Two where the design has two independent checks for the
   * same attack: removing only one of them changes nothing, which is the point
   * of having two, so the mutation removes both.
   */
  readonly edits: readonly Edit[];
  /** Containers that must restart to pick the change up. */
  readonly restart?: readonly string[];
  readonly suite: "unit" | "e2e";
  /** A test that must fail. Matched against the runner's output. */
  readonly killedBy: string;
}

const MUTATIONS: readonly Mutation[] = [
  {
    name: "gateway: the CEL rule allows every tool",
    edits: [
      {
        file: "spikes/gateway/gateway/config.yaml",
        find: '- allow: "mcp.tool.target in jwt.allowed && mcp.tool.name in jwt.allowed[mcp.tool.target].tools"',
        replace: '- allow: "true"',
      },
    ],
    restart: ["sf-p0-08-gateway"],
    suite: "e2e",
    killedBy: "tools/list returns exactly the profile's tools",
  },
  {
    name: "gateway: exchanged tokens are cached (default settings)",
    edits: [
      {
        file: "spikes/gateway/gateway/config.yaml",
        find: "maxEntries: 0",
        replace: "maxEntries: 8192",
        all: true,
      },
    ],
    restart: ["sf-p0-08-gateway"],
    suite: "e2e",
    killedBy: "a token reused after its run ended is refused",
  },
  {
    name: "broker: treats a run it was never told about as alive",
    edits: [
      {
        file: "packages/broker/src/runs.ts",
        find: '      if (entry === undefined) return "unknown";\n      if (entry.ended) return "ended";',
        replace:
          '      if (entry === undefined) return "active";\n      if (entry.ended) return "ended";',
      },
    ],
    restart: ["sf-p0-08-broker"],
    suite: "e2e",
    killedBy: "a token for a run the coordinator never started is refused",
  },
  {
    // Two layers stop an ended run: the registry marks it ended, and the token
    // source refuses to mint for a run it has revoked. Either alone is enough.
    name: "broker: forgets that a run ended (registry and token source)",
    edits: [
      {
        file: "packages/broker/src/runs.ts",
        find: "      entry.ended = true;\n      entry.tokens.clear();",
        replace: "",
      },
      {
        file: "packages/broker/src/upstream.ts",
        find: "      revokedRuns.add(runId);",
        replace: "",
      },
    ],
    restart: ["sf-p0-08-broker"],
    suite: "e2e",
    killedBy: "a token reused after its run ended is refused",
  },
  {
    name: "broker: accepts a run token without authenticating the gateway",
    edits: [
      {
        file: "packages/broker/src/exchange.ts",
        find: "  if (!client.ok) return deny(ctx, client.error, {});\n  const gateway = ctx.gateways.get(client.value.clientId);",
        replace: "  const gateway = [...ctx.gateways.values()][0];",
      },
    ],
    restart: ["sf-p0-08-broker"],
    suite: "e2e",
    killedBy: "a valid run token alone does not buy an upstream token",
  },
  {
    // Two layers stop a just-expired token: the broker verifies `exp` with no
    // leeway, and it never reports a lifetime past the run's own `exp`.
    name: "broker: allows the gateway's 60 s expiry leeway (verification and lifetime cap)",
    edits: [
      {
        file: "packages/broker/src/run-token.ts",
        find: "clockTolerance: options.clockToleranceSeconds ?? 0,",
        replace: "clockTolerance: options.clockToleranceSeconds ?? 60,",
      },
      {
        file: "packages/broker/src/exchange.ts",
        find: "    claims.exp - ctx.now(),\n",
        replace: "",
      },
    ],
    restart: ["sf-p0-08-broker"],
    suite: "e2e",
    killedBy: "a token that expired seconds ago gets nothing",
  },
  {
    name: "upstream server: does not check the token's audience",
    edits: [
      {
        file: "packages/broker/src/testing/resource-server.ts",
        find: "      audience: options.audience,\n",
        replace: "",
      },
    ],
    restart: ["sf-p0-08-upstream-tracker", "sf-p0-08-upstream-wiki"],
    suite: "e2e",
    killedBy: "a gateway that sends one server's token to another gets it refused upstream",
  },
  {
    name: "broker: does not check that the run is alive (unit)",
    edits: [
      {
        file: "packages/broker/src/runs.ts",
        find: '      if (entry === undefined) return "unknown";\n      if (entry.ended) return "ended";',
        replace: '      if (entry === undefined || entry.ended) return "active";',
      },
    ],
    suite: "unit",
    killedBy: "a token works only between run.start and run.end",
  },
  {
    name: "broker: does not cap scope at the run's maximum",
    edits: [
      {
        file: "packages/broker/src/exchange.ts",
        find: "  if (excess.length > 0) {",
        replace: "  if (excess.length < 0) {",
      },
    ],
    suite: "unit",
    killedBy: "refuses scope beyond the run's maximum",
  },
  {
    name: "broker: does not check the resource against the run's allowed set",
    edits: [
      {
        file: "packages/broker/src/exchange.ts",
        find: "  if (allowed === undefined) {",
        replace: "  if (allowed === null) {",
      },
    ],
    suite: "unit",
    killedBy: "refuses a resource outside the run's allowed set",
  },
  {
    name: "broker: accepts a run token with several audiences",
    edits: [
      {
        file: "packages/broker/src/run-token.ts",
        find: '  if (typeof payload.aud !== "string") {\n    return err({ code: "wrong_audience"',
        replace: '  if (payload.aud === undefined) {\n    return err({ code: "wrong_audience"',
      },
    ],
    suite: "unit",
    killedBy: "is rejected when aud is a list that merely includes the gateway",
  },
  {
    name: "broker: accepts a replayed client assertion",
    edits: [
      {
        file: "packages/broker/src/client-auth.ts",
        find: '    return err(oauthError("invalid_client", "client assertion replayed"));',
        replace: "",
      },
    ],
    suite: "unit",
    killedBy: "refuses a client assertion that was already used",
  },
  {
    name: "broker: accepts a replayed admin command",
    edits: [
      {
        file: "packages/broker/src/admin.ts",
        find: ' return err("command replayed");',
        replace: ";",
      },
    ],
    suite: "unit",
    killedBy: "works once: a captured command cannot be replayed",
  },
  {
    name: "broker: refreshes one connection concurrently",
    edits: [
      {
        file: "packages/broker/src/upstream.ts",
        find: "    const next = previous.then(task, task);",
        replace: "    const next = task();",
      },
    ],
    suite: "unit",
    killedBy: "serializes concurrent refreshes so rotation never looks like theft",
  },
  {
    name: "broker: sends an empty scope upstream",
    edits: [
      {
        file: "packages/broker/src/upstream.ts",
        find: "    if (scopes.length === 0 && grant.scopes.length > 0) {",
        replace: "    if (scopes.length < 0) {",
      },
    ],
    suite: "unit",
    killedBy: "refuses an empty scope, which upstream would read as 'everything'",
  },
  {
    name: "broker: keeps a token minted while its run was ending",
    edits: [
      {
        file: "packages/broker/src/upstream.ts",
        find: "        if (revokedRuns.has(request.runId)) {",
        replace: '        if (revokedRuns.has("")) {',
      },
    ],
    suite: "unit",
    killedBy: "does not hand out a token when the run ends while the refresh is in flight",
  },
  {
    name: "broker: leaves a run's upstream tokens live when the run ends",
    edits: [
      {
        file: "packages/broker/src/broker.ts",
        find: "      const { revoked, failed } = await tokens.revokeRun(runId);",
        replace: "      const { revoked, failed } = { revoked: 0, failed: 0 };",
      },
    ],
    suite: "unit",
    killedBy: "revokes the run's upstream tokens at the authorization server when the run ends",
  },
  {
    name: "broker: reports the upstream lifetime even past the run's own",
    edits: [
      {
        file: "packages/broker/src/exchange.ts",
        find: "    claims.exp - ctx.now(),\n",
        replace: "",
      },
    ],
    suite: "unit",
    killedBy: "never reports a lifetime beyond the run's, the upstream's or the cap",
  },
];

function run(command: string, args: readonly string[], cwd: string) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", env: process.env });
  return { status: result.status ?? 1, output: `${result.stdout}\n${result.stderr}` };
}

async function waitForStack(): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const [gateway, broker, tracker, wiki] = await Promise.all([
        fetch("http://127.0.0.1:59000/mcp", { method: "POST" }),
        fetch("http://127.0.0.1:59020/healthz"),
        fetch("http://127.0.0.1:59040/healthz"),
        fetch("http://127.0.0.1:59041/healthz"),
      ]);
      // The broker reports healthy before it has stored its connections; give it a moment.
      if (gateway.status === 401 && broker.ok && tracker.ok && wiki.ok) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return;
      }
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("stack did not come back up");
}

async function restart(containers: readonly string[]): Promise<void> {
  if (containers.length === 0) return;
  const result = run("docker", ["restart", ...containers], SPIKE);
  if (result.status !== 0) throw new Error(`docker restart failed: ${result.output}`);
  await waitForStack();
}

function test(suite: Mutation["suite"]) {
  return suite === "unit"
    ? run("bun", ["test", "packages/broker"], REPO)
    : run("bun", ["test", "./test"], SPIKE);
}

function apply(edit: Edit, source: string, mutation: string): string {
  const occurrences = source.split(edit.find).length - 1;
  if (occurrences === 0 || (!edit.all && occurrences !== 1)) {
    throw new Error(`${mutation}: expected to find the code once, found it ${occurrences} times`);
  }
  return edit.all
    ? source.replaceAll(edit.find, edit.replace)
    : source.replace(edit.find, edit.replace);
}

const survivors: string[] = [];
for (const mutation of MUTATIONS) {
  const originals = new Map<string, string>();
  const mutated = new Map<string, string>();
  for (const edit of mutation.edits) {
    const path = `${REPO}${edit.file}`;
    if (!originals.has(path)) originals.set(path, readFileSync(path, "utf8"));
    const source = mutated.get(path) ?? originals.get(path) ?? "";
    mutated.set(path, apply(edit, source, mutation.name));
  }
  let outcome: ReturnType<typeof test>;
  try {
    for (const [path, contents] of mutated) writeFileSync(path, contents);
    await restart(mutation.restart ?? []);
    outcome = test(mutation.suite);
  } finally {
    for (const [path, contents] of originals) writeFileSync(path, contents);
    await restart(mutation.restart ?? []);
  }
  // Bun prints each failure where it happens and again in its summary.
  const failures = [
    ...new Set(
      outcome.output
        .split("\n")
        .filter((line) => line.startsWith("(fail)"))
        .map((line) => line.replace(/^\(fail\) /, "").replace(/ \[[\d.]+ms\]$/, "")),
    ),
  ];
  const killed = outcome.status !== 0 && failures.some((line) => line.includes(mutation.killedBy));
  console.log(`${killed ? "KILLED  " : "SURVIVED"}  ${mutation.name}`);
  console.log(`          ${mutation.suite}: ${failures.length} test(s) failed`);
  for (const failure of failures.slice(0, 4)) console.log(`            - ${failure}`);
  if (failures.length > 4) console.log(`            ... and ${failures.length - 4} more`);
  if (!killed) {
    survivors.push(mutation.name);
    console.log(`          expected a failure in: ${mutation.killedBy}`);
  }
}

// The files are restored; make sure the unmutated code still passes.
const clean = test("unit");
if (clean.status !== 0) throw new Error("unit tests fail after restoring the files");

console.log(`\n${MUTATIONS.length - survivors.length}/${MUTATIONS.length} mutations killed`);
if (survivors.length > 0) {
  console.error(`survivors: ${survivors.join("; ")}`);
  process.exit(1);
}

/**
 * The coordinator stand-in as a command: mints a run token, starts the run at
 * the broker and prints the token. For poking at the gateway by hand.
 *
 *   bun scripts/mint-run-token.ts [--profile bugfix-small] [--ttl 300] [--no-start]
 *   bun scripts/mint-run-token.ts --end <run id>
 *
 * The token it prints is a short-lived credential for this local stack only.
 */
import { endRun, loadCoordinatorKey, mintRun, PROFILES, registerRun } from "../src/coordinator.ts";

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const key = await loadCoordinatorKey();
const ending = option("end");
if (ending !== undefined) {
  console.log(JSON.stringify((await endRun(key, ending)).body));
  process.exit(0);
}

const profile = option("profile") ?? "triage-readonly";
if (!(profile in PROFILES)) {
  console.error(`unknown profile ${profile}; choose one of ${Object.keys(PROFILES).join(", ")}`);
  process.exit(2);
}
const run = await mintRun(key, { profile, ttlSeconds: Number(option("ttl") ?? "300") });
if (!process.argv.includes("--no-start")) {
  const started = await registerRun(key, run);
  if (started.status !== 200) {
    console.error(`broker refused to start the run: ${JSON.stringify(started.body)}`);
    process.exit(1);
  }
}
console.log(
  JSON.stringify(
    {
      run_id: run.claims.run_id,
      profile,
      expires_at: new Date(run.claims.exp * 1000).toISOString(),
      allowed: run.claims.allowed,
      token: run.token,
    },
    null,
    2,
  ),
);

/**
 * A coordinator's git proxy supervisor in a process of its own (up-git-proxy.test.ts): it keeps
 * the proxy for a state directory (`keepFor`), opens one session, prints it as a JSON line, and
 * waits to be killed. A SIGKILL is a coordinator crash.
 *
 * argv[2]: a JSON file with the binary, the state directory and the session to open.
 */
import { readFileSync } from "node:fs";
import { superviseGitProxy } from "../../src/up-git-proxy.ts";

const config = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as {
  binary: string;
  keepFor: string;
  keepaliveMs: number;
  upstream: string;
  runId: string;
  ref: string;
  expiresInMs: number;
};

// Gone with the test that started it.
const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent) process.exit(1);
}, 500).unref();

const started = await superviseGitProxy({
  binary: config.binary,
  keepFor: config.keepFor,
  keepaliveMs: config.keepaliveMs,
  onLog: (line) => process.stderr.write(`${line}\n`),
});
if (!started.ok) {
  process.stderr.write(`${started.error.message}\n`);
  process.exit(1);
}
const now = Date.now();
const session = await started.value.proxy.open({
  id: `gs:${config.runId}`,
  runId: config.runId,
  stage: { id: "implement", attempt: 1 },
  repo: "acme/widget",
  upstream: config.upstream,
  pushRefs: [config.ref],
  reach: "loopback",
  expiresAt: now + config.expiresInMs,
  maxExpiresAt: now + 10 * config.expiresInMs,
  credential: async () => ({
    ok: true,
    value: { token: "test-token-upstream", expiresAt: Date.now() + 600_000 },
  }),
});
if (!session.ok) {
  process.stderr.write(`${session.error.message}\n`);
  process.exit(1);
}
process.stdout.write(
  `${JSON.stringify({
    event: "session",
    id: session.value.id,
    remoteUrl: session.value.remoteUrl,
    pid: started.value.pid(),
    expiresAt: now + config.expiresInMs,
  })}\n`,
);
setInterval(() => {}, 60_000);

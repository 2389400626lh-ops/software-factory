// Stands in for `factory up` in supervisor.test.ts: prints the ready line for the port it was
// given (or a made-up one for 0), then waits for SIGTERM. With `--ready-json` that is the JSON
// line, without it the old `factory up: serving <url>` line. `--legacy` makes it an older
// factory, which refuses `--ready-json` and `--parent-pid` the way the real CLI refuses an
// unknown option (stderr, exit 2). `--crash-after-ms <n>` exits 3 after n ms, once: the file
// named by `--crash-marker` stops the restarted copy from crashing again.
import { existsSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const at = (flag) => {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
};
if (args.includes("--legacy")) {
  const unknown = args.find((a) => a === "--ready-json" || a === "--parent-pid");
  if (unknown) {
    process.stderr.write(
      `factory: unknown option: ${unknown}\n\nfactory: the software factory CLI\n`,
    );
    process.exit(2);
  }
}
const asked = Number(at("--port") ?? 0);
const port = asked || 40000 + Math.floor(Math.random() * 20000);
const url = `http://127.0.0.1:${port}`;
if (args.includes("--ready-json"))
  process.stdout.write(`${JSON.stringify({ event: "ready", url, port, version: "0.0.0-fake" })}\n`);
process.stdout.write(`factory up: serving ${url}\n  store:   fake\n`);
const crash = at("--crash-after-ms");
const marker = at("--crash-marker");
if (crash && marker && !existsSync(marker)) {
  setTimeout(() => {
    writeFileSync(marker, "");
    process.stderr.write("fake-up: crashing\n");
    process.exit(3);
  }, Number(crash));
}
process.on("SIGTERM", () => {
  process.stdout.write("factory up: SIGTERM, shutting down\n");
  process.exit(0);
});
setInterval(() => {}, 1000);

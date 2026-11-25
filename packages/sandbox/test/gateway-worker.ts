// Crash after provisioning, before giving the worker a chance to release anything.
import { createDockerProvider } from "../src/docker.ts";

const [prefix, image, gatewayImage, host] = process.argv.slice(2);
if (!prefix || !image || !gatewayImage || !host) throw new Error("Missing worker arguments");
await createDockerProvider({ image, gatewayImage, containerNamePrefix: prefix }).create({
  ttlMs: 120_000,
  network: { mode: "allowlist", allow: [host] },
});
process.kill(process.pid, "SIGKILL");

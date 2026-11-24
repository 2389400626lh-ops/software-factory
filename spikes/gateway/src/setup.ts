/**
 * Generates the spike's key material at runtime. Nothing here is ever
 * committed: `.run/` is git-ignored and `run.sh` deletes it on teardown.
 *
 * Only two private keys touch the disk, because two processes must be handed
 * one: the coordinator stand-in (the test process) and the gateway container.
 * The broker's and the upstream authorization server's keys never leave their
 * process memory.
 */
import { chmod, mkdir, writeFile } from "node:fs/promises";
import {
  exportPrivateJwk,
  exportPrivateKeyPem,
  generateSigningKey,
  publicJwks,
} from "@agentrail/broker";
import { KEY_FILES, RUN_DIR } from "./config.ts";

async function writePrivate(file: URL, contents: string): Promise<void> {
  await writeFile(file, contents, { mode: 0o600 });
  await chmod(file, 0o600);
}

await mkdir(new URL("keys/", RUN_DIR), { recursive: true, mode: 0o700 });

const coordinator = await generateSigningKey();
await writePrivate(
  KEY_FILES.coordinatorPrivateJwk,
  JSON.stringify(await exportPrivateJwk(coordinator)),
);
await writeFile(KEY_FILES.coordinatorJwks, JSON.stringify(publicJwks(coordinator)));

const gatewayClient = await generateSigningKey();
await writePrivate(KEY_FILES.gatewayClientPem, await exportPrivateKeyPem(gatewayClient));
await writeFile(KEY_FILES.gatewayClientJwks, JSON.stringify(publicJwks(gatewayClient)));

// agentgateway encrypts MCP session ids only when it is given a key (AES-256-GCM,
// 64 hex characters). Without one a session id is readable base64 JSON.
const sessionKey = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
  byte.toString(16).padStart(2, "0"),
).join("");
await writePrivate(KEY_FILES.gatewayEnv, `SESSION_KEY=${sessionKey}\n`);

console.log(
  `generated runtime keys: coordinator kid=${coordinator.kid} gateway-client kid=${gatewayClient.kid}`,
);

/**
 * Generates the negative-control gateway's own key material at runtime, next
 * to the default stack's (see ../src/setup.ts). Run only when the overlay is
 * about to start. It leaves the default stack's keys alone.
 */
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { exportPrivateKeyPem, generateSigningKey, publicJwks } from "@agentrail/broker";
import { KEY_FILES, RUN_DIR } from "../src/config.ts";

async function writePrivate(file: URL, contents: string): Promise<void> {
  await writeFile(file, contents, { mode: 0o600 });
  await chmod(file, 0o600);
}

await mkdir(new URL("keys/", RUN_DIR), { recursive: true, mode: 0o700 });

const client = await generateSigningKey();
await writePrivate(KEY_FILES.negativeGatewayClientPem, await exportPrivateKeyPem(client));
await writeFile(KEY_FILES.negativeGatewayClientJwks, JSON.stringify(publicJwks(client)));

const sessionKey = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
  byte.toString(16).padStart(2, "0"),
).join("");
await writePrivate(KEY_FILES.negativeGatewayEnv, `SESSION_KEY=${sessionKey}\n`);

console.log(`generated negative-control keys: gateway-negative-client kid=${client.kid}`);

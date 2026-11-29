import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { missing, writePrivateFile } from "./files.ts";
import { secret } from "./secret.ts";
import type { Issuance, IssuanceJournal } from "./upstream.ts";
import { type GrantVault, grantId } from "./vault.ts";

/** Platform adapter supplies a stable 32-byte key for this vault. */
export interface VaultKeychain {
  getKey(): Promise<Uint8Array>;
}

/** Read a provisioned generic password containing a base64-encoded AES key. */
export function macosVaultKeychain(account: string, service = "agentrail-broker"): VaultKeychain {
  return {
    async getKey() {
      let output: string;
      try {
        const result = await promisify(execFile)(
          "/usr/bin/security",
          ["find-generic-password", "-s", service, "-a", account, "-w"],
          { encoding: "utf8", timeout: 120_000 },
        );
        output = result.stdout.trim();
      } catch {
        throw new Error("could not read broker vault key from macOS Keychain");
      }
      if (!/^[A-Za-z0-9+/]{43}=$/.test(output)) throw new Error("invalid Keychain vault key");
      return Buffer.from(output, "base64");
    },
  };
}

function fileKey(path: string): Buffer {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (!missing(error)) throw error;
    try {
      writePrivateFile(path, randomBytes(32), true);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.size !== 32 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new Error("expected owner-only 0600 vault key file");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

interface Contents {
  grants: Record<string, { token: string; connectedAt?: string; scopes: readonly string[] }>;
  issuances: Record<string, Omit<Issuance, "accessToken"> & { accessToken: string }>;
}
const version = Buffer.from("ARV1");

/** Single coordinator writer. The refresh grants and pending revocations share the encrypted file. */
export async function openEncryptedVault(
  path: string,
  source: { keyFile: string } | { keychain: VaultKeychain },
): Promise<GrantVault & { journal: IssuanceJournal }> {
  const key =
    "keyFile" in source ? fileKey(source.keyFile) : Buffer.from(await source.keychain.getKey());
  if (key.length !== 32) throw new TypeError("expected a 256-bit vault key");
  function load(): Contents {
    let data: Buffer;
    try {
      data = readFileSync(path);
    } catch (error) {
      if (missing(error)) return { grants: {}, issuances: {} };
      throw error;
    }
    if (!data.subarray(0, 4).equals(version) || data.length < 32)
      throw new Error("invalid vault format");
    const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(4, 16));
    decipher.setAAD(version);
    decipher.setAuthTag(data.subarray(16, 32));
    const bytes = Buffer.concat([decipher.update(data.subarray(32)), decipher.final()]);
    return JSON.parse(bytes.toString("utf8"));
  }
  function update(change: (contents: Contents) => void) {
    const contents = load();
    change(contents);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(version);
    const bytes = Buffer.concat([cipher.update(JSON.stringify(contents)), cipher.final()]);
    writePrivateFile(path, Buffer.concat([version, nonce, cipher.getAuthTag(), bytes]));
  }
  load(); // Authenticate existing state before serving requests.
  return {
    async get(id) {
      const row = load().grants[grantId(id)];
      return (
        row && {
          refreshToken: secret(row.token),
          scopes: row.scopes,
          ...(row.connectedAt !== undefined && { connectedAt: row.connectedAt }),
        }
      );
    },
    async put(id, grant) {
      update(({ grants }) => {
        grants[grantId(id)] = {
          token: grant.refreshToken.expose(),
          scopes: grant.scopes,
          ...(grant.connectedAt !== undefined && { connectedAt: grant.connectedAt }),
        };
      });
    },
    async delete(id) {
      update(({ grants }) => {
        delete grants[grantId(id)];
      });
    },
    journal: {
      list: () =>
        Object.values(load().issuances).map((row) => ({
          ...row,
          accessToken: secret(row.accessToken),
        })),
      put(row) {
        update(({ issuances }) => {
          issuances[row.id] = { ...row, accessToken: row.accessToken.expose() };
        });
      },
      delete(id) {
        update(({ issuances }) => {
          delete issuances[id];
        });
      },
    },
  };
}

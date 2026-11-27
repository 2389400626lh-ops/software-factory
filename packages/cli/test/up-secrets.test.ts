/**
 * The credential store's guarantees (Wave 3b): a key made on first use is created only if absent,
 * on both backends, and every caller gets the one that was kept (P2-R3a H10); the file store
 * syncs each secret and its directory before it returns, and checks the directory without
 * following a symlink (P2-R3a L2). Every value is a fake (`dGVzdC…`, base64url of `test…`).
 */
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRunner } from "@agentrail/github-app";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileSecretStore, keychainSecretStore, memorySecretStore } from "../src/up-secrets.ts";

let dir = "";
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), "sf-p2-f56-secrets-"));
});
afterEach(() => {
  fs.chmodSync(dir, 0o700);
  fs.rmSync(dir, { recursive: true, force: true });
});

const posix = process.platform !== "win32";
const FIRST = "dGVzdC1maXJzdC1rZXk";
const SECOND = "dGVzdC1zZWNvbmQta2V5";
/** What is left in a directory: never a temporary file. */
const entries = (path: string) => fs.readdirSync(path).sort();

describe("create, if absent (P2-R3a H10)", () => {
  it("on files: the first start's key is kept, and the second start is given it", async () => {
    const secrets = join(dir, "secrets");
    const a = fileSecretStore(secrets);
    const b = fileSecretStore(secrets);
    expect(await a.create("mcp.vault_key", FIRST)).toEqual({ value: FIRST, made: true });
    expect(await b.create("mcp.vault_key", SECOND)).toEqual({ value: FIRST, made: false });
    expect(await b.get("mcp.vault_key")).toBe(FIRST);
    expect(entries(secrets)).toEqual(["mcp.vault_key"]);
    if (posix) expect(fs.statSync(join(secrets, "mcp.vault_key")).mode & 0o777).toBe(0o600);
    // `set` still replaces, for what the owner rotates.
    await a.set("mcp.vault_key", SECOND);
    expect(await a.get("mcp.vault_key")).toBe(SECOND);
  });

  it("on the macOS Keychain: added without -U, so an item that exists is kept and read back", async () => {
    // A fake `security`: one Keychain item per account, as the real one keeps them.
    const items = new Map<string, string>();
    const lines: string[] = [];
    const security: CommandRunner = async (_command, args, input) => {
      if (args[0] === "find-generic-password") {
        const account = args[args.indexOf("-a") + 1] as string;
        const value = items.get(account);
        return value === undefined
          ? { code: 44, stdout: "", stderr: "not found" }
          : { code: 0, stdout: `${value}\n`, stderr: "" };
      }
      const line = (input ?? "").trim();
      lines.push(line);
      const words = line.split(" ");
      const account = words[words.indexOf("-a") + 1] as string;
      const value = words[words.indexOf("-w") + 1] as string;
      if (items.has(account) && !words.includes("-U"))
        // errSecDuplicateItem
        return { code: 45, stdout: "", stderr: "already exists" };
      items.set(account, value);
      return { code: 0, stdout: "", stderr: "" };
    };
    const store = keychainSecretStore(security);
    expect(await store.create("push.vapid_key", FIRST)).toEqual({ value: FIRST, made: true });
    expect(await store.create("push.vapid_key", SECOND)).toEqual({ value: FIRST, made: false });
    expect(items.get("push.vapid_key")).toBe(FIRST);
    expect(lines.every((l) => !l.includes(" -U "))).toBe(true);
    // A Keychain that refuses the item and has none: said, without the value.
    const refusing = keychainSecretStore(async (_c, args) =>
      args[0] === "find-generic-password"
        ? { code: 44, stdout: "", stderr: "" }
        : { code: 51, stdout: "", stderr: "" },
    );
    const failure = await refusing.create("push.vapid_key", FIRST).catch((e: Error) => e.message);
    expect(failure).toBe("could not store push.vapid_key in the macOS Keychain");
  });

  it("in memory, the same way", async () => {
    const store = memorySecretStore();
    expect(await store.create("mcp.client_key", FIRST)).toEqual({ value: FIRST, made: true });
    expect(await store.create("mcp.client_key", SECOND)).toEqual({ value: FIRST, made: false });
  });
});

describe("the file store's writes and directory (P2-R3a L2)", () => {
  /** fs, with `fsyncSync` failing on the call `fails` picks. */
  function failingSync(fails: (fd: number) => boolean) {
    return {
      fsyncSync(fd: number) {
        if (fails(fd)) throw Object.assign(new Error("injected EIO"), { code: "EIO" });
        fs.fsyncSync(fd);
      },
    };
  }
  const isDir = (fd: number) => fs.fstatSync(fd).isDirectory();

  it.skipIf(!posix)("syncs the file and then the directory before it returns", async () => {
    const secrets = join(dir, "secrets");
    const synced: string[] = [];
    const store = fileSecretStore(secrets, {
      fsyncSync(fd) {
        synced.push(isDir(fd) ? "directory" : "file");
        fs.fsyncSync(fd);
      },
    });
    await store.create("mcp.vault_key", FIRST);
    // The new directory's name in its parent first (P2-R3d L2), then the file, then the directory.
    expect(synced).toEqual(["directory", "file", "directory"]);
    synced.length = 0;
    await store.set("push.vapid_key", SECOND);
    expect(synced).toEqual(["file", "directory"]);
  });

  it.skipIf(!posix)(
    "makes each directory it creates durable in its parent (P2-R3d L2)",
    async () => {
      const secrets = join(dir, "a", "b", "secrets");
      const synced: string[] = [];
      const paths = new Map<number, string>();
      const store = fileSecretStore(secrets, {
        openSync(path, flags, mode) {
          const fd = fs.openSync(path, flags, mode);
          paths.set(fd, String(path));
          return fd;
        },
        fsyncSync(fd) {
          if (isDir(fd)) synced.push(paths.get(fd) ?? "?");
          fs.fsyncSync(fd);
        },
      });
      await store.create("mcp.vault_key", FIRST);
      // Outermost first: dir (for a), a (for b), b (for secrets), then secrets itself.
      expect(synced).toEqual([dir, join(dir, "a"), join(dir, "a", "b"), secrets]);
    },
  );

  it.skipIf(!posix)(
    "syncs the directory before it hands back a key it read (P2-R3d L2)",
    async () => {
      const secrets = join(dir, "secrets");
      await fileSecretStore(secrets).create("mcp.vault_key", FIRST);
      const synced: string[] = [];
      const reader = fileSecretStore(secrets, {
        fsyncSync(fd) {
          synced.push(isDir(fd) ? "directory" : "file");
          fs.fsyncSync(fd);
        },
      });
      expect(await reader.get("mcp.vault_key")).toBe(FIRST);
      expect(synced).toEqual(["directory"]);
      // Nothing to hand back, nothing synced.
      synced.length = 0;
      expect(await reader.get("push.vapid_key")).toBeUndefined();
      expect(synced).toEqual([]);
    },
  );

  it("publishes nothing, and leaves no temporary file, when the file can't be synced", async () => {
    const secrets = join(dir, "secrets");
    const store = fileSecretStore(
      secrets,
      failingSync((fd) => !isDir(fd)),
    );
    await expect(store.create("mcp.vault_key", FIRST)).rejects.toThrow(/injected EIO/);
    await expect(store.set("mcp.vault_key", FIRST)).rejects.toThrow(/injected EIO/);
    expect(entries(secrets)).toEqual([]);
    expect(await fileSecretStore(secrets).get("mcp.vault_key")).toBeUndefined();
  });

  it.skipIf(!posix)("fails the start when the directory can't be synced", async () => {
    const secrets = join(dir, "secrets");
    const store = fileSecretStore(secrets, failingSync(isDir));
    // The caller learns the key may not be durable, so it encrypts nothing under it.
    await expect(store.create("mcp.vault_key", FIRST)).rejects.toThrow(/injected EIO/);
    expect(entries(secrets).filter((e) => e.endsWith(".tmp"))).toEqual([]);
  });

  it("publishes nothing when the link fails for any reason but an existing name", async () => {
    const secrets = join(dir, "secrets");
    const store = fileSecretStore(secrets, {
      linkSync() {
        throw Object.assign(new Error("injected EIO"), { code: "EIO" });
      },
    });
    await expect(store.create("mcp.vault_key", FIRST)).rejects.toThrow(/injected EIO/);
    expect(entries(secrets)).toEqual([]);
  });

  it.skipIf(!posix)("refuses a directory others can enter, before reading or writing", async () => {
    const secrets = join(dir, "secrets");
    fs.mkdirSync(secrets, { mode: 0o700 });
    fs.writeFileSync(join(secrets, "slack.app_token"), "test-token-xapp-1", { mode: 0o600 });
    fs.chmodSync(secrets, 0o750);
    const store = fileSecretStore(secrets);
    await expect(store.get("slack.app_token")).rejects.toThrow(/open to other users/);
    await expect(store.set("mcp.vault_key", FIRST)).rejects.toThrow(/open to other users/);
    await expect(store.create("mcp.vault_key", FIRST)).rejects.toThrow(/open to other users/);
    expect(entries(secrets)).toEqual(["slack.app_token"]);
  });

  it.skipIf(!posix)("refuses a directory another user owns", async () => {
    const secrets = join(dir, "secrets");
    fs.mkdirSync(secrets, { mode: 0o700 });
    // The directory's own descriptor says another uid owns it.
    const store = fileSecretStore(secrets, {
      fstatSync: ((fd: number) => {
        const info = fs.fstatSync(fd);
        return info.isDirectory() ? Object.assign(info, { uid: info.uid + 1 }) : info;
      }) as typeof fs.fstatSync,
    });
    await expect(store.get("slack.app_token")).rejects.toThrow(/belongs to another user/);
    await expect(store.create("mcp.vault_key", FIRST)).rejects.toThrow(/belongs to another user/);
    expect(entries(secrets)).toEqual([]);
  });

  it("refuses a symlinked directory, without following it", async () => {
    const real = join(dir, "real");
    fs.mkdirSync(real, { mode: 0o700 });
    fs.writeFileSync(join(real, "slack.app_token"), "test-token-xapp-1", { mode: 0o600 });
    const link = join(dir, "secrets");
    fs.symlinkSync(real, link, "dir");
    const store = fileSecretStore(link);
    await expect(store.get("slack.app_token")).rejects.toThrow(/is a symlink/);
    await expect(store.set("mcp.vault_key", FIRST)).rejects.toThrow(/is a symlink/);
    await expect(store.create("mcp.vault_key", FIRST)).rejects.toThrow(/is a symlink/);
    expect(entries(real)).toEqual(["slack.app_token"]);
  });
});

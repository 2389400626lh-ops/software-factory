// The Keychain-backed store, against a fake `security` (an injected command runner). These tests
// never touch the real Keychain.
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AppCredentials, secret } from "../src/index.ts";
import {
  type CommandRunner,
  fileCredentialStore,
  keychainCredentialStore,
  keychainService,
  platformCredentialStore,
} from "../src/store.ts";
import { fakePem } from "./support.ts";

interface Call {
  args: readonly string[];
  input: string | undefined;
}
type Reply = { code: number | null; stdout: string; stderr: string };

/**
 * Behaves like /usr/bin/security for the three commands the store uses: add (through `-i` on
 * stdin), find (`-w` prints the password) and delete, with exit 44 for a missing item. `fail`
 * answers a call instead, for errors.
 */
function fakeSecurity() {
  const items = new Map<string, string>();
  const calls: Call[] = [];
  let fail: ((call: Call) => Reply | "throw" | undefined) | undefined;
  const parse = (tokens: readonly string[]) => {
    const o: { s?: string; a?: string; w?: string; keychain?: string } = {};
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i] as string;
      if (t === "-s" || t === "-a") o[t.slice(1) as "s" | "a"] = tokens[++i] ?? "";
      // find's -w is "print the password"; add's takes the password.
      else if (t === "-w" && tokens[0] === "add-generic-password") o.w = tokens[++i] ?? "";
      else if (t === "-U" || t === "-w") continue;
      else o.keychain = t;
    }
    return { ...o, key: `${o.keychain ?? "login"}|${o.s}|${o.a}` };
  };
  const exec = (tokens: readonly string[]): Reply => {
    const o = parse(tokens);
    const missing = {
      code: 44,
      stdout: "",
      stderr:
        "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n",
    };
    switch (tokens[0]) {
      case "add-generic-password":
        items.set(o.key, o.w ?? "");
        return { code: 0, stdout: "", stderr: "" };
      case "find-generic-password": {
        const v = items.get(o.key);
        return v === undefined ? missing : { code: 0, stdout: `${v}\n`, stderr: "" };
      }
      case "delete-generic-password":
        return items.delete(o.key) ? { code: 0, stdout: "", stderr: "" } : missing;
      default:
        return { code: 1, stdout: "", stderr: `security: unknown command "${tokens[0]}"\n` };
    }
  };
  const run: CommandRunner = async (command, args, input) => {
    expect(command).toBe("/usr/bin/security");
    const call = { args: [...args], input };
    calls.push(call);
    const failed = fail?.(call);
    if (failed === "throw") throw new Error("spawn ENOENT");
    if (failed) return failed;
    if (args[0] === "-i") {
      let last: Reply = { code: 0, stdout: "", stderr: "" };
      for (const line of (input ?? "").split("\n").filter(Boolean)) last = exec(line.split(/\s+/));
      return last;
    }
    return exec(args);
  };
  return {
    run,
    items,
    calls,
    failWith(f: typeof fail) {
      fail = f;
    },
  };
}

const KEY = fakePem("test-key-material-keychain");
function credentials(overrides: Partial<AppCredentials> = {}): AppCredentials {
  return {
    host: "github.com",
    webBaseUrl: "https://github.com",
    apiBaseUrl: "https://api.github.com",
    id: 123,
    slug: "agentrail-factory-0a1b2c3d",
    name: "agentrail-factory-0a1b2c3d",
    clientId: "Iv23-test-123",
    owner: { login: "test-owner", type: "User" },
    htmlUrl: "https://github.com/apps/agentrail-factory-0a1b2c3d",
    permissions: { checks: "write", metadata: "read" },
    events: [],
    createdAt: "2026-11-24T12:00:00Z",
    installationId: null,
    privateKey: secret(KEY),
    webhookSecret: secret("test-webhook-secret-kc"),
    clientSecret: secret("test-client-secret-kc"),
    ...overrides,
  };
}
const ref = { host: "github.com", slug: "agentrail-factory-0a1b2c3d" };
const fileName = "agentrail-factory-0a1b2c3d@github.com.json";
const SERVICE = "agentrail-github-app:github.com/agentrail-factory-0a1b2c3d";

let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sf-p1-27-keychain-"));
  dir = join(root, "github-apps");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Every secret value, raw and as it is sent (base64). */
const secretsIn = (text: string) =>
  ["test-key-material-keychain", "test-webhook-secret-kc", "test-client-secret-kc"].some((s) =>
    text.includes(s),
  );

describe("keychainCredentialStore", () => {
  it("stores the secrets in the Keychain and only metadata in the file", async () => {
    const sec = fakeSecurity();
    const store = keychainCredentialStore({ dir, run: sec.run });
    expect(await store.put(credentials())).toEqual({ ok: true, value: undefined });

    const file = await readFile(join(dir, fileName), "utf8");
    expect(secretsIn(file)).toBe(false);
    expect(file).not.toContain("BEGIN");
    expect(JSON.parse(file)).toMatchObject({
      version: 2,
      slug: ref.slug,
      clientId: "Iv23-test-123",
      secrets: { kind: "macos-keychain", location: SERVICE, parts: 1 },
    });
    expect([...sec.items.keys()]).toEqual([`login|${SERVICE}|secrets`]);

    // The secrets only ever travel on stdin, never in a command line (`ps` shows those).
    for (const call of sec.calls) expect(secretsIn(call.args.join(" "))).toBe(false);
    const adds = sec.calls.filter((c) => c.args[0] === "-i");
    expect(adds).toHaveLength(1);
    expect(adds[0]?.input).toMatch(
      new RegExp(`^add-generic-password -U -s ${SERVICE} -a secrets -w [A-Za-z0-9+/=]+\\n$`),
    );

    const got = await store.get(ref);
    if (!got.ok) throw new Error(got.error.message);
    expect(got.value.privateKey.expose()).toBe(KEY);
    expect(got.value.clientSecret.expose()).toBe("test-client-secret-kc");
    expect(got.value.webhookSecret?.expose()).toBe("test-webhook-secret-kc");
    expect(got.value.id).toBe(123);
    expect(JSON.stringify(got.value)).not.toContain("test-key-material");
  });

  it("replaces an app's entry, and keeps a null webhook secret", async () => {
    const sec = fakeSecurity();
    const store = keychainCredentialStore({ dir, run: sec.run });
    await store.put(credentials());
    await store.put(
      credentials({
        installationId: 77,
        webhookSecret: null,
        clientSecret: secret("test-client-secret-2"),
      }),
    );
    const got = await store.get(ref);
    if (!got.ok) throw new Error(got.error.message);
    expect(got.value.installationId).toBe(77);
    expect(got.value.webhookSecret).toBeNull();
    expect(got.value.clientSecret.expose()).toBe("test-client-secret-2");
    expect(sec.items.size).toBe(1);
  });

  it("splits long secrets into parts that fit security -i's line, and drops parts no longer used", async () => {
    const sec = fakeSecurity();
    const store = keychainCredentialStore({ dir, run: sec.run });
    const long = fakePem("A".repeat(7000));
    await store.put(credentials({ privateKey: secret(long) }));
    const file = JSON.parse(await readFile(join(dir, fileName), "utf8"));
    expect(file.secrets.parts).toBe(4);
    for (const c of sec.calls.filter((c) => c.args[0] === "-i"))
      expect((c.input ?? "").length).toBeLessThan(4000);
    const got = await store.get(ref);
    expect(got.ok && got.value.privateKey.expose()).toBe(long);

    await store.put(credentials());
    expect(JSON.parse(await readFile(join(dir, fileName), "utf8")).secrets.parts).toBe(1);
    expect([...sec.items.keys()]).toEqual([`login|${SERVICE}|secrets`]);
    const short = await store.get(ref);
    expect(short.ok && short.value.privateKey.expose()).toBe(KEY);
  });

  it("lists from the files alone, without asking the Keychain", async () => {
    const sec = fakeSecurity();
    const store = keychainCredentialStore({ dir, run: sec.run });
    await store.put(credentials());
    const before = sec.calls.length;
    const listed = await store.list();
    if (!listed.ok) throw new Error(listed.error.message);
    expect(listed.value.apps.map((a) => a.slug)).toEqual([ref.slug]);
    expect(listed.value.apps[0]).not.toHaveProperty("privateKey");
    expect(listed.value.problems).toEqual([]);
    expect(sec.calls.length).toBe(before);
  });

  it("deletes the file and the Keychain items, and leftovers of a failed put", async () => {
    const sec = fakeSecurity();
    const store = keychainCredentialStore({ dir, run: sec.run });
    await store.put(credentials());
    expect(await store.delete(ref)).toEqual({ ok: true, value: true });
    expect(sec.items.size).toBe(0);
    expect(await readdir(dir)).toEqual([]);
    expect(await store.delete(ref)).toEqual({ ok: true, value: false });

    // Items with no file (the file write failed after the Keychain write): delete finds them.
    sec.items.set(`login|${SERVICE}|secrets`, "eA==");
    sec.items.set(`login|${SERVICE}|secrets.1`, "eA==");
    expect(await store.delete(ref)).toEqual({ ok: true, value: true });
    expect(sec.items.size).toBe(0);
    const gone = await store.get(ref);
    expect(gone.ok ? "ok" : gone.error.code).toBe("not_found");
  });

  it("uses the keychain file it is given", async () => {
    const sec = fakeSecurity();
    const store = keychainCredentialStore({ dir, run: sec.run, keychain: "/tmp/test.keychain-db" });
    await store.put(credentials());
    expect([...sec.items.keys()]).toEqual([`/tmp/test.keychain-db|${SERVICE}|secrets`]);
    expect((await store.get(ref)).ok).toBe(true);
    const spaced = keychainCredentialStore({ dir, run: sec.run, keychain: "/tmp/a b.keychain" });
    const r = await spaced.put(credentials());
    expect(r.ok ? "ok" : r.error.code).toBe("invalid_options");
  });

  it("a failed security add is an error value that never quotes what security echoed", async () => {
    const sec = fakeSecurity();
    const store = keychainCredentialStore({ dir, run: sec.run });
    // In -i mode, security repeats the failed line, password included, on stderr.
    sec.failWith((c) =>
      c.args[0] === "-i"
        ? { code: 1, stdout: "", stderr: `security: unknown command "${c.input}": returned 1\n` }
        : undefined,
    );
    const r = await store.put(credentials());
    expect(r.ok ? "ok" : r.error.code).toBe("io_error");
    if (!r.ok) {
      expect(r.error.message).toContain("security exited 1");
      expect(r.error.message).not.toMatch(/add-generic-password|[A-Za-z0-9+/]{40}/);
      expect(secretsIn(r.error.message)).toBe(false);
    }
    // Nothing was written: no file names secrets that aren't there.
    expect(await readdir(dir)).toEqual([]);
  });

  it("a locked keychain or a refused prompt says so", async () => {
    const sec = fakeSecurity();
    const store = keychainCredentialStore({ dir, run: sec.run });
    await store.put(credentials());
    sec.failWith((c) =>
      c.args[0] === "find-generic-password"
        ? {
            code: 51,
            stdout: "",
            stderr: "security: SecKeychainSearchCopyNext: User interaction is not allowed.\n",
          }
        : undefined,
    );
    const r = await store.get(ref);
    expect(r.ok ? "ok" : r.error.code).toBe("io_error");
    if (!r.ok) expect(r.error.message).toContain("the keychain is locked, or access was refused");
  });

  it("other security failures and a missing security are error values", async () => {
    const sec = fakeSecurity();
    const store = keychainCredentialStore({ dir, run: sec.run });
    await store.put(credentials());
    sec.failWith((c) =>
      c.args[0] === "find-generic-password"
        ? { code: 25, stdout: "", stderr: "security: something else went wrong\n" }
        : undefined,
    );
    const r = await store.get(ref);
    expect(r.ok ? "ok" : r.error).toMatchObject({
      code: "io_error",
      message: expect.stringContaining("security exited 25: security: something else went wrong"),
    });

    sec.failWith(() => "throw");
    for (const result of [await store.get(ref), await store.put(credentials())]) {
      expect(result.ok ? "ok" : result.error).toMatchObject({
        code: "io_error",
        message: expect.stringContaining("could not run /usr/bin/security"),
      });
    }
    const del = await store.delete(ref);
    expect(del.ok ? "ok" : del.error.code).toBe("io_error");
  });

  it("a file whose Keychain item is gone is not_found; a garbled item is invalid_file", async () => {
    const sec = fakeSecurity();
    const store = keychainCredentialStore({ dir, run: sec.run });
    await store.put(credentials());
    sec.items.set(`login|${SERVICE}|secrets`, Buffer.from("not json").toString("base64"));
    const garbled = await store.get(ref);
    expect(garbled.ok ? "ok" : garbled.error.code).toBe("invalid_file");
    sec.items.set(`login|${SERVICE}|secrets`, "not base64 !");
    const bad = await store.get(ref);
    expect(bad.ok ? "ok" : bad.error.code).toBe("invalid_file");
    sec.items.clear();
    const missing = await store.get(ref);
    expect(missing.ok ? "ok" : missing.error.code).toBe("not_found");
  });

  it("moves the secrets of a file written before it into the Keychain on first read", async () => {
    await fileCredentialStore({ dir }).put(credentials());
    expect(secretsIn(await readFile(join(dir, fileName), "utf8"))).toBe(true);
    const sec = fakeSecurity();
    const store = keychainCredentialStore({ dir, run: sec.run });
    const got = await store.get(ref);
    expect(got.ok && got.value.privateKey.expose()).toBe(KEY);
    const file = await readFile(join(dir, fileName), "utf8");
    expect(secretsIn(file)).toBe(false);
    expect(JSON.parse(file).version).toBe(2);
    expect(sec.items.size).toBe(1);
    const again = await store.get(ref);
    expect(again.ok && again.value.clientSecret.expose()).toBe("test-client-secret-kc");
  });

  it("the plain file store refuses a file whose secrets are in the Keychain", async () => {
    const sec = fakeSecurity();
    await keychainCredentialStore({ dir, run: sec.run }).put(credentials());
    const plain = fileCredentialStore({ dir });
    const r = await plain.get(ref);
    expect(r.ok ? "ok" : r.error).toMatchObject({
      code: "invalid_file",
      message: expect.stringContaining("macos-keychain"),
    });
    // Listing still works: the metadata is in the file.
    const listed = await plain.list();
    expect(listed.ok && listed.value.apps.map((a) => a.slug)).toEqual([ref.slug]);
  });

  it("names items per factory and per app", () => {
    expect(keychainService(ref)).toBe(SERVICE);
    expect(keychainService({ host: "ghe.example.com:8443", slug: "x" })).toBe(
      "agentrail-github-app:ghe.example.com:8443/x",
    );
  });
});

describe("platformCredentialStore", () => {
  it("uses the Keychain on macOS", async () => {
    const sec = fakeSecurity();
    await platformCredentialStore({ dir, run: sec.run, platform: "darwin" }).put(credentials());
    expect(sec.items.size).toBe(1);
    expect(secretsIn(await readFile(join(dir, fileName), "utf8"))).toBe(false);
  });

  it("uses the file store elsewhere, and never runs security", async () => {
    for (const platform of ["linux", "win32"]) {
      const sec = fakeSecurity();
      const sub = join(dir, platform);
      const store = platformCredentialStore({
        dir: sub,
        run: sec.run,
        platform,
        skipModeChecks: true,
      });
      await store.put(credentials());
      expect(sec.calls).toEqual([]);
      expect(secretsIn(await readFile(join(sub, fileName), "utf8"))).toBe(true);
      expect((await store.get(ref)).ok).toBe(true);
    }
  });
});

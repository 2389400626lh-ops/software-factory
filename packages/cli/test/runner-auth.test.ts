import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRunner } from "@agentrail/github-app";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { runner } from "../src/runner.ts";
import {
  defaultRunnerCredentialPath,
  fileRunnerCredentialStore,
  platformRunnerCredentialStore,
  type RunnerCredential,
} from "../src/runner-auth.ts";

const posix = process.platform !== "win32";
const runnerToken = (c: string) => `sfr_${c.repeat(43)}`;
const enrollToken = (c: string) => `sfe_${c.repeat(43)}`;
const dirs: string[] = [];
const servers: { close(): void }[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "sf-runner-auth-"));
  dirs.push(dir);
  return dir;
}
function credential(url: string, token = runnerToken("A")): RunnerCredential {
  return { url, runnerId: "runner-1", workspaceId: "ws-1", workspaceName: "Acme", token };
}
function io(store: ReturnType<typeof fileRunnerCredentialStore>, extra = {}) {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    cwd: process.cwd(),
    version: "1.2.3",
    env: {},
    out: (text: string) => lines.push(text),
    err: (text: string) => errors.push(text),
    credentials: store,
    sleep: async () => {},
    ...extra,
  };
}
function command(argv: string[], runnerIo: Parameters<typeof runner>[1]) {
  const parsed = parseArgs(["runner", ...argv]);
  if (parsed.command !== "runner") throw new Error(JSON.stringify(parsed));
  return runner(parsed.args, runnerIo);
}

/** A loopback stand-in for the hosted enrollment routes. */
async function hosted(
  handle: (route: string, body: Record<string, unknown>, req: IncomingMessage) => [number, unknown],
) {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      text += chunk;
    });
    req.on("end", () => {
      const route = (req.url ?? "").replace("/api/hosted/runner/", "");
      const [status, body] = handle(route, text ? JSON.parse(text) : {}, req);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Emulates `/usr/bin/security` well enough for the GitHub App Keychain vault. */
function fakeKeychain(fail = false) {
  const items = new Map<string, string>();
  const run: CommandRunner = async (_command, args, input) => {
    const line = args[0] === "-i" ? (input ?? "").trim().split(" ") : [...args];
    const flag = (name: string) => line[line.indexOf(name) + 1] ?? "";
    const key = `${flag("-s")}|${flag("-a")}`;
    if (line[0] === "add-generic-password") {
      if (fail) return { code: 51, stdout: "", stderr: "User interaction is not allowed." };
      items.set(key, flag("-w"));
      return { code: 0, stdout: "", stderr: "" };
    }
    const value = items.get(key);
    if (line[0] === "find-generic-password")
      return value === undefined
        ? { code: 44, stdout: "", stderr: "" }
        : { code: 0, stdout: `${value}\n`, stderr: "" };
    if (line[0] === "delete-generic-password")
      return { code: items.delete(key) ? 0 : 44, stdout: "", stderr: "" };
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  return { items, run };
}

describe("runner credential store", () => {
  it("resolves the per-platform default path and the FACTORY_CONFIG_DIR override", () => {
    expect(defaultRunnerCredentialPath({}, "linux", "/home/me")).toBe(
      "/home/me/.config/agentrail/runner-credentials.json",
    );
    expect(defaultRunnerCredentialPath({ XDG_CONFIG_HOME: "/xdg" }, "linux", "/home/me")).toBe(
      "/xdg/agentrail/runner-credentials.json",
    );
    expect(
      defaultRunnerCredentialPath(
        { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
        "win32",
        "C:\\Users\\me",
      ),
    ).toBe("C:\\Users\\me\\AppData\\Local\\Agentrail\\runner-credentials.json");
    expect(defaultRunnerCredentialPath({ FACTORY_CONFIG_DIR: "/cfg" }, "darwin", "/Users/me")).toBe(
      "/cfg/runner-credentials.json",
    );
  });

  it("keeps one private entry per origin and lists them without tokens", async () => {
    const dir = join(await tempDir(), "config");
    const path = join(dir, "runner-credentials.json");
    const store = fileRunnerCredentialStore({ path });
    expect(await store.list()).toEqual([]);
    await store.put(credential("https://a.example.test"));
    await store.put(credential("https://b.example.test", runnerToken("B")));
    await store.put(credential("https://a.example.test", runnerToken("C")));
    if (posix) {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
    }
    const listed = await store.list();
    expect(listed.map((c) => c.url)).toEqual(["https://b.example.test", "https://a.example.test"]);
    expect(JSON.stringify(listed)).not.toContain("sfr_");
    expect((await store.get("https://a.example.test"))?.token).toBe(runnerToken("C"));
    expect(await store.get("https://missing.example.test")).toBeUndefined();
    expect(await store.delete("https://a.example.test")).toBe(true);
    expect(await store.delete("https://a.example.test")).toBe(false);
    expect((await store.list()).map((c) => c.url)).toEqual(["https://b.example.test"]);
    if (posix) {
      await chmod(path, 0o644);
      await expect(store.list()).rejects.toThrow(/readable by other users/);
    }
  });

  it("puts the token in the macOS Keychain and falls back to the private file", async () => {
    const dir = await tempDir();
    const keychain = fakeKeychain();
    const env = { FACTORY_CONFIG_DIR: dir };
    const store = platformRunnerCredentialStore({ env, platform: "darwin", run: keychain.run });
    expect(store.location).toContain("macos-keychain");
    const url = "https://a.example.test";
    expect(await store.put(credential(url))).toEqual({ secretStore: "macos-keychain" });
    const file = await readFile(join(dir, "runner-credentials.json"), "utf8");
    expect(file).not.toContain("sfr_");
    expect(keychain.items.size).toBe(1);
    expect(await store.get(url)).toEqual(credential(url));
    expect(await store.delete(url)).toBe(true);
    expect(keychain.items.size).toBe(0);

    const locked = platformRunnerCredentialStore({
      env,
      platform: "darwin",
      run: fakeKeychain(true).run,
    });
    expect(await locked.put(credential(url))).toEqual({ secretStore: "file" });
    expect(await locked.get(url)).toEqual(credential(url));
    if (posix) expect((await stat(join(dir, "runner-credentials.json"))).mode & 0o777).toBe(0o600);
  });
});

describe("factory runner login, enroll and logout", () => {
  it("parses the new subcommands and keeps their flags apart", () => {
    expect(parseArgs(["runner", "login", "--url", "https://x.test", "--no-open"])).toMatchObject({
      command: "runner",
      args: { op: "login", url: "https://x.test", noOpen: true },
    });
    expect(parseArgs(["runner", "login"]).command).toBe("error");
    expect(parseArgs(["runner", "enroll", "--url", "https://x.test", "--no-open"]).command).toBe(
      "error",
    );
    expect(parseArgs(["runner", "logout", "--token", "test-token-unused"]).command).toBe("error");
    expect(parseArgs(["runner", "logout"])).toMatchObject({ args: { op: "logout" } });
  });

  it("logs in through browser approval and saves the delivered credential", async () => {
    const store = fileRunnerCredentialStore({ path: join(await tempDir(), "c.json") });
    let polls = 0;
    const requests: Record<string, unknown>[] = [];
    let origin = "";
    origin = await hosted((route, body) => {
      requests.push({ route, ...body });
      if (route === "device/start")
        return [
          200,
          {
            deviceCode: `sfd_${"D".repeat(43)}`,
            userCode: "ABCD-EFGH",
            verificationUrl: `${origin}/runner/approve?code=ABCD-EFGH`,
            expiresIn: 600,
            interval: 2,
          },
        ];
      if (route === "device/poll" && ++polls < 3) return [202, { status: "pending" }];
      return [
        200,
        {
          status: "approved",
          runner: { id: "runner-9", name: "ci-box" },
          workspaceId: "ws-9",
          workspaceName: "Acme",
          token: runnerToken("Z"),
        },
      ];
    });
    const opened: string[] = [];
    const run = io(store, { openBrowser: (url: string) => void opened.push(url) });
    expect(await command(["login", "--url", origin, "--name", "ci-box", "--json"], run)).toBe(0);
    expect(opened).toEqual([`${origin}/runner/approve?code=ABCD-EFGH`]);
    expect(run.errors.join("")).toContain("ABCD-EFGH");
    const result = JSON.parse(run.lines.join(""));
    expect(result).toMatchObject({
      ok: true,
      url: origin,
      runnerId: "runner-9",
      runnerName: "ci-box",
      workspaceName: "Acme",
    });
    expect(run.lines.join("") + run.errors.join("")).not.toContain("sfr_");
    expect(requests[0]).toMatchObject({ route: "device/start", name: "ci-box" });
    expect(polls).toBe(3);
    expect(await store.get(origin)).toEqual({
      url: origin,
      runnerId: "runner-9",
      workspaceId: "ws-9",
      workspaceName: "Acme",
      token: runnerToken("Z"),
    });
  });

  it("refuses an approval page on another origin and reports an expired login", async () => {
    const store = fileRunnerCredentialStore({ path: join(await tempDir(), "c.json") });
    let verificationUrl = "https://phish.example.test/approve";
    const origin = await hosted((route) =>
      route === "device/start"
        ? [200, { deviceCode: "sfd_x", userCode: "ABCD-EFGH", verificationUrl, expiresIn: 600 }]
        : [410, { error: "Device code expired" }],
    );
    const opened: string[] = [];
    const first = io(store, { openBrowser: (url: string) => void opened.push(url) });
    expect(await command(["login", "--url", origin], first)).toBe(1);
    expect(first.errors.join("")).toContain("another origin");
    verificationUrl = `${origin}/runner/approve?code=ABCD-EFGH`;
    const second = io(store, { openBrowser: (url: string) => void opened.push(url) });
    expect(await command(["login", "--url", origin, "--no-open"], second)).toBe(1);
    expect(second.errors.join("")).toContain("expired");
    expect(opened).toEqual([]);
    expect(await store.list()).toEqual([]);
  });

  it("exchanges a one-time enrollment token and never echoes it", async () => {
    const store = fileRunnerCredentialStore({ path: join(await tempDir(), "c.json") });
    const spent = new Set<string>();
    const origin = await hosted((_route, body) => {
      const token = String(body.token);
      if (spent.has(token)) return [401, { error: "Invalid enrollment token" }];
      spent.add(token);
      return [
        200,
        {
          runner: { id: "runner-2", name: body.name ?? "laptop" },
          workspaceId: "ws-2",
          workspaceName: "Acme",
          token: runnerToken("Y"),
        },
      ];
    });
    const once = enrollToken("E");
    const first = io(store);
    expect(await command(["enroll", "--url", origin, "--token", once], first)).toBe(0);
    expect(first.lines.join("")).toContain("connected to workspace Acme");
    expect((await store.get(origin))?.token).toBe(runnerToken("Y"));
    const replay = io(store, { env: { FACTORY_ENROLL_TOKEN: once } });
    expect(await command(["enroll", "--url", origin], replay)).toBe(1);
    expect(replay.errors.join("")).toContain("already used");
    expect(replay.errors.join("")).not.toContain(once);
    const malformed = io(store);
    expect(await command(["enroll", "--url", origin, "--token", "test-token-raw"], malformed)).toBe(
      2,
    );
    expect(malformed.errors.join("")).not.toContain("test-token-raw");
    const insecure = io(store);
    expect(
      await command(["enroll", "--url", "http://example.test", "--token", once], insecure),
    ).toBe(2);
  });

  it("revokes the runner on logout and forgets it even when the server is unreachable", async () => {
    const store = fileRunnerCredentialStore({ path: join(await tempDir(), "c.json") });
    const auth: string[] = [];
    const origin = await hosted((route, _body, req) => {
      auth.push(`${route} ${req.headers.authorization}`);
      return [200, { ok: true }];
    });
    await store.put(credential(origin));
    const out = io(store);
    expect(await command(["logout", "--json"], out)).toBe(0);
    expect(auth).toEqual([`logout Bearer ${runnerToken("A")}`]);
    expect(JSON.parse(out.lines.join(""))).toMatchObject({ ok: true, url: origin, revoked: true });
    expect(await store.list()).toEqual([]);
    expect(await command(["logout"], io(store))).toBe(1);

    const offline = "http://127.0.0.1:9";
    await store.put(credential(offline));
    const unreachable = io(store);
    expect(await command(["logout", "--url", offline], unreachable)).toBe(0);
    expect(unreachable.lines.join("")).toContain("could not be reached");
    expect(await store.list()).toEqual([]);
  });

  it("enrolls the runner image once and reuses its saved token on restart", async () => {
    const store = fileRunnerCredentialStore({ path: join(await tempDir(), "c.json") });
    const once = enrollToken("E");
    const requests: string[] = [];
    const origin = await hosted((route, body, req) => {
      requests.push(route);
      if (route === "enroll" && body.token === once)
        return [
          200,
          {
            runner: { id: "runner-2", name: "container" },
            workspaceId: "ws-2",
            workspaceName: "Acme",
            token: runnerToken("Y"),
          },
        ];
      if (req.headers.authorization !== `Bearer ${runnerToken("Y")}`) return [401, {}];
      return [200, route === "claim" ? { job: null } : { ok: true, workspaceName: "Acme" }];
    });
    const run = io(store, {
      env: { FACTORY_PREISOLATED: "1", FACTORY_URL: origin, FACTORY_ENROLL_TOKEN: once },
      probe: () => false,
    });
    expect(await command(["run", "--once", "--url", "https://other.example.test"], run)).toBe(2);
    expect(requests).toEqual([]);
    for (let start = 0; start < 2; start++) {
      expect(await command(["run", "--once", "--dry-run"], run)).toBe(0);
    }
    expect(requests.filter((r) => r === "enroll")).toHaveLength(1);
    expect(requests.filter((r) => r === "heartbeat")).toHaveLength(2);
    expect([...run.lines, ...run.errors].join("")).not.toMatch(/sfr_|sfe_/);
  });

  it("runs with the saved credential when no token is given and shows it in status", async () => {
    const store = fileRunnerCredentialStore({ path: join(await tempDir(), "c.json") });
    const origin = "https://runner.example.test";
    await store.put(credential(origin));
    const seen: string[] = [];
    const fetchImpl: NonNullable<Parameters<typeof runner>[1]["fetch"]> = async (url, init) => {
      const headers = init?.headers as Record<string, string>;
      seen.push(`${url} ${headers.authorization}`);
      return String(url).endsWith("/claim")
        ? Response.json({ job: null })
        : Response.json({ ok: true, workspaceName: "Acme" });
    };
    const run = io(store, {
      env: { FACTORY_PREISOLATED: "1" },
      fetch: fetchImpl,
      probe: () => false,
    });
    expect(await command(["run", "--once", "--dry-run"], run)).toBe(0);
    expect(seen).toContain(`${origin}/api/hosted/runner/heartbeat Bearer ${runnerToken("A")}`);
    expect(run.lines.join("")).not.toContain("sfr_");

    const mismatch = io(store, { env: { FACTORY_PREISOLATED: "1" }, fetch: fetchImpl });
    expect(await command(["run", "--once", "--url", "https://other.example.test"], mismatch)).toBe(
      2,
    );
    expect(mismatch.errors.join("")).toContain("factory runner login");

    const status = io(store, { env: { FACTORY_PREISOLATED: "1" } });
    expect(await command(["status", "--json"], status)).toBe(0);
    const shown = JSON.parse(status.lines.join(""));
    expect(shown.credentials).toEqual([
      { url: origin, workspaceName: "Acme", runnerId: "runner-1" },
    ]);
    expect(status.lines.join("")).not.toContain("sfr_");
    const text = io(store, { env: { FACTORY_PREISOLATED: "1" } });
    expect(await command(["status"], text)).toBe(0);
    expect(text.lines.join("")).toContain(`Saved runner: runner-1 in Acme (${origin})`);
  });
});

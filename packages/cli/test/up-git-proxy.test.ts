/**
 * The supervised factory-net git proxy (up-git-proxy.ts) with the real binary: a session clones
 * and pushes through it to a local `git http-backend` upstream, a push outside the session's ref
 * is refused and recorded, a killed proxy is restarted, and shutdown removes the socket.
 *
 * Uses FACTORY_NET_BIN or go/factory-net/bin/factory-net, else builds it when Go is installed
 * (as packages/net's binary test does); skipped when neither is available.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { findFactoryNet, keptGitProxyDir, superviseGitProxy } from "../src/up-git-proxy.ts";

const run = promisify(execFile);
const GIT_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};
const git = async (cwd: string, args: string[]) =>
  (await run("git", args, { cwd, env: GIT_ENV })).stdout.trim();

const moduleDir = resolve(import.meta.dirname, "..", "..", "..", "go", "factory-net");
const found = findFactoryNet(process.env);
const hasGo = found !== undefined || spawnSync("go", ["version"]).status === 0;
if (!hasGo)
  console.warn("[packages/cli] skipping the git proxy supervisor test: no factory-net and no Go");

it("resolves the git proxy from the installation or an explicit override when compiled", async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "sf-p1-39-net-")));
  try {
    const bin = join(root, "bin");
    const checkoutRoot = join(root, "checkout");
    const checkoutBin = join(checkoutRoot, "go/factory-net/bin");
    const pathBin = join(root, "path");
    for (const directory of [bin, checkoutBin, pathBin])
      await mkdir(directory, { recursive: true });
    const executablePath = join(bin, "factory");
    await writeFile(executablePath, "");
    const options = { executablePath, checkoutRoot };
    const env = { PATH: pathBin };
    expect(findFactoryNet(env, options)).toBeUndefined();
    for (const directory of [pathBin, checkoutBin, bin]) {
      const candidate = join(directory, "factory-net");
      await writeFile(candidate, "", { mode: 0o755 });
      expect(findFactoryNet(env, options)).toBe(directory === bin ? candidate : undefined);
      expect(findFactoryNet(env, { executablePath: null, checkoutRoot })).toBe(
        directory === pathBin ? candidate : join(checkoutBin, "factory-net"),
      );
    }
    expect(findFactoryNet({ ...env, FACTORY_NET_BIN: join(pathBin, "factory-net") }, options)).toBe(
      join(pathBin, "factory-net"),
    );
    expect(
      findFactoryNet({ ...env, FACTORY_NET_BIN: join(bin, "missing") }, options),
    ).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("looks for factory-net.exe on Windows and factory-net elsewhere", async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "sf-dist-net-")));
  try {
    const bin = join(root, "bin");
    await mkdir(bin, { recursive: true });
    const executablePath = join(bin, "factory");
    await writeFile(executablePath, "");
    const options = { executablePath, checkoutRoot: join(root, "checkout") };
    await writeFile(join(bin, "factory-net.exe"), "", { mode: 0o755 });
    expect(findFactoryNet({}, options, "win32")).toBe(join(bin, "factory-net.exe"));
    expect(findFactoryNet({}, options, "linux")).toBeUndefined();
    await writeFile(join(bin, "factory-net"), "", { mode: 0o755 });
    expect(findFactoryNet({}, options, "darwin")).toBe(join(bin, "factory-net"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** Smart HTTP over `git http-backend` for the repositories under `root`, as the forge. */
async function httpBackend(root: string) {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const child = spawn("git", ["http-backend"], {
      env: {
        ...GIT_ENV,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? "GET",
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        REMOTE_ADDR: "127.0.0.1",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.receivepack",
        GIT_CONFIG_VALUE_0: "true",
        ...(typeof req.headers["git-protocol"] === "string"
          ? { GIT_PROTOCOL: req.headers["git-protocol"] }
          : {}),
        ...(typeof req.headers["content-encoding"] === "string"
          ? { HTTP_CONTENT_ENCODING: req.headers["content-encoding"] }
          : {}),
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    req.pipe(child.stdin);
    let head = Buffer.alloc(0);
    let started = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (started) return void res.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      started = true;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.subarray(0, end).toString("latin1").split("\r\n")) {
        const colon = line.indexOf(":");
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else headers[name] = value;
      }
      res.writeHead(status, headers);
      res.write(head.subarray(end + 4));
    });
    child.on("close", () => {
      if (!started) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** The forge: acme/widget.git with one commit on main, served over smart HTTP. */
async function bareForge(dir: string) {
  const work = join(dir, "work");
  await mkdir(work);
  await git(dir, ["init", "-q", "-b", "main", "--template=", work]);
  await writeFile(join(work, "README.md"), "# widget\n");
  await git(work, ["add", "-A"]);
  await git(work, [
    "-c",
    "user.name=F",
    "-c",
    "user.email=f@example.test",
    "commit",
    "-q",
    "-m",
    "base",
  ]);
  await mkdir(join(dir, "forge", "acme"), { recursive: true });
  await git(dir, ["clone", "-q", "--bare", work, join(dir, "forge", "acme", "widget.git")]);
  return httpBackend(join(dir, "forge"));
}

async function factoryNet(dir: string) {
  if (found) return found;
  const binary = join(dir, "factory-net");
  await run("go", ["build", "-p", "2", "-o", binary, "./cmd/factory-net"], { cwd: moduleDir });
  return binary;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`no ${what} in ${ms} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sf-p1-32-gitproxy-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

(hasGo ? it : it.skip)(
  "keeps a session on the replacement proxy when the original exits during credential lookup",
  async () => {
    const options = { binary: await factoryNet(dir), keepFor: dir, restartDelayMs: 50 };
    const started = await superviseGitProxy(options);
    if (!started.ok) throw new Error(started.error.message);
    const supervised = started.value;
    const state = keptGitProxyDir(dir);
    const runId = "r_0123456789abcdef0123456789abcded";
    const expiresAt = Date.now() + 120_000;
    const original = supervised.pid();
    if (original === undefined) throw new Error("no original Git proxy");
    let resume = () => {};
    const waitForRestart = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let credentialStarted = false;
    try {
      const opening = supervised.proxy.open({
        id: "gs:replacement",
        runId,
        stage: { id: "implement", attempt: 1 },
        repo: "acme/widget",
        upstream: "http://127.0.0.1:1/acme/widget.git",
        pushRefs: [`refs/heads/factory/${runId}/implement`],
        reach: "loopback",
        expiresAt,
        credential: async () => {
          credentialStarted = true;
          await waitForRestart;
          return { ok: true, value: { token: "test-token-upstream", expiresAt } };
        },
      });
      await waitFor(() => credentialStarted, "credential lookup to start");
      process.kill(original, "SIGKILL");
      await waitFor(async () => {
        if (supervised.pid() === original || supervised.pid() === undefined) return false;
        const probe = await supervised.proxy.pushes("gs:replacement");
        return !probe.ok && probe.error.code === "not_found";
      }, "the replacement proxy");
      resume();
      expect((await opening).ok).toBe(true);
      const saved = JSON.parse(await readFile(join(state, "proxy.json"), "utf8"));
      expect(saved.sessionsUntil).toBe(expiresAt);
    } finally {
      resume();
      const pid = supervised.pid();
      await supervised.close();
      if (pid !== undefined)
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Already gone.
        }
    }
  },
  60_000,
);

(hasGo ? it : it.skip)(
  "retires each crashed proxy's keeper while the replacement stays up",
  async () => {
    const started = await superviseGitProxy({
      binary: await factoryNet(dir),
      keepFor: dir,
      keepaliveMs: 3000,
      restartDelayMs: 50,
    });
    if (!started.ok) throw new Error(started.error.message);
    const current = started.value;
    const retired: number[] = [];
    const groupMembers = async (group: number) => {
      const { stdout } = await run("ps", ["-A", "-o", "pgid=", "-o", "stat="]);
      return stdout.split("\n").filter((line) => {
        const [pgid, state] = line.trim().split(/\s+/);
        // An orphan can briefly remain a zombie while the OS reaps it.
        return Number(pgid) === group && state && !state.startsWith("Z");
      }).length;
    };
    try {
      for (let generation = 0; generation < 3; generation++) {
        const pid = current.pid();
        if (pid === undefined) throw new Error("no running proxy");
        await waitFor(async () => (await groupMembers(pid)) >= 2, "the proxy and its keeper");
        retired.push(pid);
        process.kill(pid, "SIGKILL");
        await waitFor(async () => {
          if (current.pid() === pid || current.pid() === undefined) return false;
          const probe = await current.proxy.pushes("sf-probe");
          return !probe.ok && probe.error.code === "not_found";
        }, "a replacement proxy answering");
        await waitFor(async () => (await groupMembers(pid)) === 0, "the old group to exit", 10_000);
      }
      expect(await Promise.all(retired.map(groupMembers))).toEqual([0, 0, 0]);
    } finally {
      await current.close();
      for (const pid of retired)
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Already gone.
        }
    }
  },
  60_000,
);

for (const operation of ["open", "extend"] as const)
  (hasGo ? it : it.skip)(
    `requires durable keeper metadata before it will ${operation} a Git session`,
    async () => {
      const options = { binary: await factoryNet(dir), keepFor: dir };
      const started = await superviseGitProxy(options);
      if (!started.ok) throw new Error(started.error.message);
      const proxy = started.value.proxy;
      const state = keptGitProxyDir(dir);
      const runId = "r_0123456789abcdef0123456789abcdee";
      const id = "gs:keeper-test";
      const initial = Date.now() + 120_000;
      const extended = initial + 120_000;
      const open = () =>
        proxy.open({
          id,
          runId,
          stage: { id: "implement", attempt: 1 },
          repo: "acme/widget",
          upstream: "http://127.0.0.1:1/acme/widget.git",
          pushRefs: [`refs/heads/factory/${runId}/implement`],
          reach: "loopback",
          expiresAt: initial,
          maxExpiresAt: extended,
          credential: async () => ({
            ok: true,
            value: { token: "test-token-upstream", expiresAt: extended },
          }),
        });
      const pid = started.value.pid();
      let closeReplacement: (() => Promise<void>) | undefined;
      try {
        if (operation === "extend") expect((await open()).ok).toBe(true);
        const deadline = (await readdir(state)).find((name) =>
          /^deadline(?:-[a-f\d-]+)?$/.test(name),
        );
        if (!deadline) throw new Error("no keeper deadline");
        const metadata = operation === "open" ? "proxy.json" : deadline;
        const blocked = join(state, `${metadata}.${process.pid}.tmp`);
        await mkdir(blocked);
        const refused = operation === "open" ? await open() : await proxy.extend?.(id, extended);
        expect(refused?.ok).toBe(false);
        if (refused && !refused.ok) expect(refused.error.code).toBe("git_proxy_persistence");
        await rm(blocked, { recursive: true });
        if (operation === "open") {
          expect(await proxy.pushes(id)).toMatchObject({ ok: false, error: { code: "not_found" } });
          expect((await open()).ok).toBe(true);
        } else {
          expect(await proxy.extend?.(id, initial)).toEqual({
            ok: true,
            value: { expiresAt: initial },
          });
          expect(await proxy.extend?.(id, extended)).toEqual({
            ok: true,
            value: { expiresAt: extended },
          });
        }
        await started.value.close();
        const next = await superviseGitProxy(options);
        if (!next.ok) throw new Error(next.error.message);
        closeReplacement = next.value.close;
        expect(next.value.pid()).toBe(pid);
        const acknowledged = operation === "extend" ? extended : initial;
        expect(Number(await readFile(join(state, deadline), "utf8"))).toBe(
          Math.ceil(acknowledged / 1000),
        );
        expect(await next.value.proxy.extend?.(id, acknowledged)).toEqual({
          ok: true,
          value: { expiresAt: acknowledged },
        });
      } finally {
        await started.value.close();
        await closeReplacement?.();
        if (pid !== undefined)
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // Already gone.
          }
      }
    },
    60_000,
  );

(hasGo ? it : it.skip)(
  "clones and pushes through a supervised factory-net, refuses other refs, restarts it, and stops it",
  async () => {
    const binary = await factoryNet(dir);
    const forge = await bareForge(dir);
    const logs: string[] = [];
    const started = await superviseGitProxy({
      binary,
      onLog: (l) => logs.push(l),
      restartDelayMs: 50,
    });
    if (!started.ok) throw new Error(started.error.message);
    const supervised = started.value;
    try {
      const runId = "r_0123456789abcdef0123456789abcdef";
      const ref = `refs/heads/factory/${runId}/implement`;
      const open = () =>
        supervised.proxy.open({
          runId,
          stage: { id: "implement", attempt: 1 },
          repo: "acme/widget",
          upstream: `http://127.0.0.1:${forge.port}/acme/widget.git`,
          pushRefs: [ref],
          reach: "loopback",
          expiresAt: Date.now() + 600_000,
          credential: async () => ({
            ok: true,
            value: { token: "test-token-upstream", expiresAt: Date.now() + 600_000 },
          }),
        });
      const session = await open();
      if (!session.ok) throw new Error(session.error.message);
      const clone = join(dir, "clone");
      await git(dir, ["clone", "-q", session.value.remoteUrl, clone]);
      await writeFile(join(clone, "fix.txt"), "fixed\n");
      await git(clone, ["add", "-A"]);
      await git(clone, [
        "-c",
        "user.name=Bot",
        "-c",
        "user.email=b@example.test",
        "commit",
        "-q",
        "-m",
        "fix",
      ]);
      await git(clone, ["push", "-q", "origin", `HEAD:${ref}`]);
      await expect(git(clone, ["push", "-q", "origin", "HEAD:refs/heads/main"])).rejects.toThrow();
      const pushes = await supervised.proxy.pushes(session.value.id);
      expect(pushes.ok && pushes.value.map((p) => [p.ref, p.accepted])).toEqual([
        [ref, true],
        ["refs/heads/main", false],
      ]);
      const forgeHead = await git(join(dir, "forge", "acme", "widget.git"), ["rev-parse", ref]);
      expect(forgeHead).toBe(await git(clone, ["rev-parse", "HEAD"]));
      await supervised.proxy.close(session.value.id);

      // A proxy that dies is started again; its sessions are gone, new ones work.
      const pid = supervised.pid();
      expect(pid).toBeDefined();
      process.kill(pid as number, "SIGKILL");
      const deadline = Date.now() + 30_000;
      while ((supervised.restarts() < 1 || supervised.pid() === pid) && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 50));
      expect(supervised.restarts()).toBe(1);
      let again = await open();
      for (let i = 0; !again.ok && i < 100; i++) {
        await new Promise((r) => setTimeout(r, 50));
        again = await open();
      }
      expect(again.ok).toBe(true);
      expect(logs.some((l) => /exited/.test(l))).toBe(true);
      expect(logs.join("\n")).not.toContain("test-token-upstream");
    } finally {
      const socket = supervised.socketPath;
      await supervised.close();
      await forge.close();
      expect(existsSync(socket)).toBe(false);
      expect(supervised.pid()).toBeUndefined();
    }
  },
  600_000,
);

// P2-R2a H4: the coordinator's git proxy lived and died with it, so an attempt outliving a
// coordinator restart lost its session, and the restarted coordinator a way to reach it.
(hasGo ? it : it.skip)(
  "a proxy kept for a coordinator outlives it while its sessions live, and the next start takes it over",
  async () => {
    const binary = await factoryNet(dir);
    const forge = await bareForge(dir);
    const stateDir = join(dir, "state");
    const runId = "r_0123456789abcdef0123456789abcdee";
    const ref = `refs/heads/factory/${runId}/implement`;
    const pids: number[] = [];
    let stderr = "";
    try {
      // The coordinator opens a session through its kept proxy, then dies (SIGKILL).
      const config = join(dir, "kept.json");
      await writeFile(
        config,
        JSON.stringify({
          binary,
          keepFor: stateDir,
          keepaliveMs: 2000,
          upstream: `http://127.0.0.1:${forge.port}/acme/widget.git`,
          runId,
          ref,
          expiresInMs: 8000,
        }),
      );
      const coordinator = spawn(
        process.execPath,
        [fileURLToPath(new URL("./up-git-proxy/kept-proc.ts", import.meta.url)), config],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      coordinator.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const line = await new Promise<{ id: string; remoteUrl: string; pid: number }>(
        (resolve, reject) => {
          let out = "";
          coordinator.stdout.on("data", (chunk: Buffer) => {
            out += chunk.toString();
            const nl = out.indexOf("\n");
            if (nl !== -1) resolve(JSON.parse(out.slice(0, nl)));
          });
          coordinator.once("exit", (code) => reject(new Error(`exited ${code}: ${stderr}`)));
        },
      );
      pids.push(line.pid);
      const exited = new Promise((r) => coordinator.once("exit", r));
      coordinator.kill("SIGKILL");
      await exited;

      // With no coordinator, the session still answers, through the same proxy.
      expect(alive(line.pid)).toBe(true);
      const clone = join(dir, "clone");
      await git(dir, ["clone", "-q", line.remoteUrl, clone]);

      // The next start takes that proxy over and reaches the session it didn't open.
      const logs: string[] = [];
      const next = await superviseGitProxy({
        binary,
        keepFor: stateDir,
        keepaliveMs: 2000,
        onLog: (l) => logs.push(l),
      });
      if (!next.ok) throw new Error(next.error.message);
      expect(next.value.pid()).toBe(line.pid);
      expect(logs.join("\n")).toMatch(/took over/);
      const extended = await next.value.proxy.extend?.(line.id, Date.now() + 10_000);
      expect(extended?.ok).toBe(true);
      await writeFile(join(clone, "fix.txt"), "fixed\n");
      await git(clone, ["add", "-A"]);
      await git(clone, [
        "-c",
        "user.name=Bot",
        "-c",
        "user.email=b@example.test",
        "commit",
        "-q",
        "-m",
        "fix",
      ]);
      await git(clone, ["push", "-q", "origin", `HEAD:${ref}`]);
      const frozen = await next.value.proxy.freeze?.(line.id);
      expect(frozen?.ok).toBe(true);
      const pushes = await next.value.proxy.pushes(line.id);
      expect(pushes.ok && pushes.value.map((p) => [p.ref, p.accepted])).toEqual([[ref, true]]);

      // An orderly stop with the session live leaves the proxy serving it until it lapses, on
      // the proxy's clock, and no longer.
      await next.value.close();
      expect(alive(line.pid)).toBe(true);
      await waitFor(
        () => !alive(line.pid),
        "the kept proxy exiting after its last session",
        20_000,
      );

      // Nothing left to take over: a new proxy, which an orderly stop with no session ends.
      const third = await superviseGitProxy({ binary, keepFor: stateDir, keepaliveMs: 2000 });
      if (!third.ok) throw new Error(third.error.message);
      const pid = third.value.pid() as number;
      pids.push(pid);
      expect(pid).not.toBe(line.pid);
      await third.value.close();
      expect(alive(pid)).toBe(false);
      expect(existsSync(join(stateDir, "git-proxy"))).toBe(false);
    } finally {
      for (const pid of pids)
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Gone.
        }
      await forge.close();
    }
  },
  600_000,
);

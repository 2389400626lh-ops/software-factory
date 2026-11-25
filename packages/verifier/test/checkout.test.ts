import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { stageCheckouts } from "../src/checkout.ts";
import { shellQuote } from "../src/command.ts";
import { fakeChange } from "./harness.ts";

const exec = promisify(execFile);
const prefix = "sf-p1-f2-git";
const authorization = "Bearer test-token-local-fixture";

it("fetches the exact revisions with an Authorization header and refuses redirects", async () => {
  const root = await mkdtemp(join(tmpdir(), `${prefix}-`));
  const originalPath = process.env.PATH;
  let followed = false;
  let allowed = 0;
  let denied = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname.startsWith("/redirect/")) {
      res.writeHead(302, { Location: req.url?.replace("/redirect/", "/followed/") ?? "/" });
      res.end();
      return;
    }
    if (url.pathname.startsWith("/followed/")) followed = true;
    if (req.headers.authorization !== authorization) {
      denied++;
      res.writeHead(401).end();
      return;
    }
    allowed++;
    const git = spawn("git", ["http-backend"], {
      env: {
        PATH: originalPath,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers["content-type"],
        CONTENT_LENGTH: req.headers["content-length"],
        HTTP_GIT_PROTOCOL:
          typeof req.headers["git-protocol"] === "string" ? req.headers["git-protocol"] : undefined,
      },
    });
    git.stdin.on("error", () => {});
    git.on("error", () => res.destroy());
    req.pipe(git.stdin);
    git.stderr.resume();
    const chunks: Buffer[] = [];
    git.stdout.on("data", (chunk) => chunks.push(chunk));
    git.on("close", (code) => {
      const cgi = Buffer.concat(chunks);
      const boundary = cgi.indexOf("\r\n\r\n");
      if (code !== 0 || boundary < 0) {
        res.writeHead(500).end();
        return;
      }
      for (const line of cgi.subarray(0, boundary).toString().split("\r\n")) {
        const colon = line.indexOf(":");
        if (colon < 0) continue;
        const header = line.slice(0, colon);
        const value = line.slice(colon + 1).trim();
        if (header.toLowerCase() === "status") res.statusCode = Number.parseInt(value, 10);
        else res.setHeader(header, value);
      }
      res.end(cgi.subarray(boundary + 4));
    });
  });
  try {
    const git = async (...args: string[]) =>
      (
        await exec("git", args, {
          cwd: root,
          env: {
            PATH: originalPath,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
          },
        })
      ).stdout.trim();
    await git("init", "--template=", "repo");
    const commit = async (content: string) => {
      await writeFile(join(root, "repo", "value.txt"), content);
      await git("-C", "repo", "add", ".");
      await git(
        "-C",
        "repo",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "-m",
        content,
      );
      return git("-C", "repo", "rev-parse", "HEAD");
    };
    const base = await commit("base");
    const head = await commit("head");
    const { stdout } = await exec("which", ["git"]);
    const argvLog = join(root, "fetch-options");
    // Record only argv. A credential must travel in the fetch subprocess environment.
    await writeFile(
      join(root, "git"),
      `#!/bin/sh
for arg do
  if [ "$arg" = "fetch" ]; then printf '%s\\n' "$@" > ${shellQuote(argvLog)}; break; fi
done
exec ${shellQuote(stdout.trim())} "$@"
`,
      { mode: 0o700 },
    );
    process.env.PATH = `${root}:${originalPath}`;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected an ephemeral HTTP port");
    const origin = `http://127.0.0.1:${address.port}`;
    const change = (url: string) => ({
      ...fakeChange,
      repo: { ...fakeChange.repo, url },
      base: { ...fakeChange.base, sha: base },
      head: { ...fakeChange.head, sha: head },
    });
    const signal = AbortSignal.timeout(15_000);
    const auth = vi.fn(async () => ({ authorization }));
    const source = `${origin}/repo/.git`;
    await expect(stageCheckouts(change(source), signal, undefined, prefix, true)).rejects.toThrow(
      "Could not stage the exact base and head commits",
    );
    expect(denied).toBeGreaterThan(0);
    const staged = await stageCheckouts(change(source), signal, auth, prefix, true);
    try {
      expect(auth).toHaveBeenCalledWith(new URL(source), signal);
      expect(allowed).toBeGreaterThan(0);
      const { stdout: content } = await exec("tar", ["-xOf", staged.archive("head"), "value.txt"]);
      expect(content).toBe("head");
      const { stdout: options } = await exec("cat", [argvLog]);
      expect(options.split("\n")).toContain("protocol.allow=never");
      expect(options.includes(authorization)).toBe(false);
    } finally {
      await staged.dispose();
    }
    await expect(
      stageCheckouts(change(`${origin}/redirect/repo/.git`), signal, auth, prefix, true),
    ).rejects.toThrow("Could not stage the exact base and head commits");
    expect(followed).toBe(false);

    auth.mockClear();
    const embedded = `https://fixture@127.0.0.1:${address.port}/repo/.git`;
    await expect(stageCheckouts(change(embedded), signal, auth, prefix)).rejects.toThrow(
      "Could not stage the exact base and head commits",
    );
    expect(auth).not.toHaveBeenCalled();
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
